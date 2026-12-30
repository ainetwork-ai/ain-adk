import type {
	A2AResponse,
	AgentCard,
	JSONRPCErrorResponse,
	JSONRPCSuccessResponse,
} from "@a2a-js/sdk";
import type {
	AgentExecutor,
	ExecutionEventBusManager,
	TaskStore,
} from "@a2a-js/sdk/server";
import {
	A2AError,
	DefaultExecutionEventBusManager,
	DefaultRequestHandler,
	JsonRpcTransportHandler,
	ServerCallContext,
} from "@a2a-js/sdk/server";
import type { Request, Response } from "express";
import type { A2AService } from "@/services/a2a.service.js";
import { loggers } from "@/utils/logger.js";

/**
 * Handles the transport layer for A2A communication.
 * It orchestrates the A2A-JS SDK components and manages the HTTP request/response lifecycle.
 */

class AINRequestHandler extends DefaultRequestHandler {
	private cardGenerator: () => AgentCard;

	constructor(
		cardGenerator: () => AgentCard,
		taskStore: TaskStore,
		executor: AgentExecutor,
		eventBusManager: ExecutionEventBusManager = new DefaultExecutionEventBusManager(),
	) {
		const card = cardGenerator();
		super(card, taskStore, executor, eventBusManager);
		this.cardGenerator = cardGenerator;
	}

	async getAgentCard(): Promise<AgentCard> {
		return this.cardGenerator();
	}
}

/** The task an A2A stream event belongs to. */
const taskIdOf = (event: JSONRPCSuccessResponse): string | undefined => {
	const result = event.result as {
		kind?: string;
		id?: string;
		taskId?: string;
	};
	return result?.kind === "task" ? result.id : result?.taskId;
};

export class A2AController {
	private jsonRpcTransportHandler: JsonRpcTransportHandler;
	private a2aService: A2AService;

	constructor(
		a2aService: A2AService,
		taskStore: TaskStore,
		cardGenerator: () => AgentCard,
	) {
		this.a2aService = a2aService;
		// The controller is responsible for setting up the SDK components.
		const requestHandler = new AINRequestHandler(
			cardGenerator,
			taskStore,
			a2aService, // Injecting the service here as the executor
		);
		this.jsonRpcTransportHandler = new JsonRpcTransportHandler(requestHandler);
	}

	/**
	 * Handles the POST /a2a request.
	 */
	public handleA2ARequest = async (req: Request, res: Response) => {
		try {
			// Set by the wallet auth middleware: the verified caller address.
			const caller: string | undefined = res.locals.a2aCaller;
			const context = caller
				? new ServerCallContext(undefined, {
						isAuthenticated: true,
						userName: caller,
					})
				: undefined;
			const rpcResponseOrStream = await this.jsonRpcTransportHandler.handle(
				req.body,
				context,
			);

			// Handle streaming responses (AsyncGenerator)
			if (
				typeof (rpcResponseOrStream as any)?.[Symbol.asyncIterator] ===
				"function"
			) {
				const stream = rpcResponseOrStream as AsyncGenerator<
					JSONRPCSuccessResponse,
					void,
					undefined
				>;
				this.streamSse(req, res, stream);
			} else {
				// Handle single JSON-RPC response
				const rpcResponse = rpcResponseOrStream as A2AResponse;
				res.status(200).json(rpcResponse);
			}
		} catch (error: unknown) {
			this.handleError(req, res, error);
		}
	};

	private async streamSse(
		req: Request,
		res: Response,
		stream: AsyncGenerator<JSONRPCSuccessResponse, void, undefined>,
	) {
		res.setHeader("Content-Type", "text/event-stream");
		res.setHeader("Cache-Control", "no-cache");
		res.setHeader("Connection", "keep-alive");
		res.flushHeaders();

		// The caller closing a message/stream before it ended (its user
		// stopped) cancels the task it started. Closing a resubscription only
		// stops watching.
		const cancelsOnClose = req.body?.method === "message/stream";
		let taskId: string | undefined;
		let closed = false;
		res.on("close", () => {
			if (res.writableFinished) return; // our own res.end()
			closed = true;
			if (cancelsOnClose && taskId) this.a2aService.abortTask(taskId);
		});

		try {
			for await (const event of stream) {
				taskId ??= taskIdOf(event);
				if (closed) {
					if (!cancelsOnClose) break;
					// Keep reading: the `canceled` status still has to reach the
					// task store, and it ends this stream right after.
					if (taskId) this.a2aService.abortTask(taskId);
					continue;
				}
				res.write(`id: ${Date.now()}\n`);
				res.write(`data: ${JSON.stringify(event)}\n\n`);
			}
		} catch (streamError: unknown) {
			loggers.server.error(
				`Error during SSE streaming (request ${req.body?.id}):`,
				streamError,
			);
			const a2aError =
				streamError instanceof A2AError
					? streamError
					: A2AError.internalError("Streaming error");
			const errorResponse: JSONRPCErrorResponse = {
				jsonrpc: "2.0",
				id: req.body?.id || null,
				error: a2aError.toJSONRPCError(),
			};
			res.write(`id: ${Date.now()}\n`);
			res.write("event: error\n");
			res.write(`data: ${JSON.stringify(errorResponse)}\n\n`);
		} finally {
			if (!res.writableEnded) {
				res.end();
			}
		}
	}

	private handleError(req: Request, res: Response, error: unknown) {
		loggers.server.error(
			"Unhandled error in AINAgent A2A POST handler:",
			error,
		);
		const a2aError =
			error instanceof A2AError
				? error
				: A2AError.internalError("General processing error");
		const errorResponse: JSONRPCErrorResponse = {
			jsonrpc: "2.0",
			id: req.body?.id || null,
			error: a2aError.toJSONRPCError(),
		};
		if (!res.headersSent) {
			res.status(500).json(errorResponse);
		} else if (!res.writableEnded) {
			res.end();
		}
	}
}

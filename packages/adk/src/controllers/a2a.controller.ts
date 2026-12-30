import type {
	A2AResponse,
	AgentCard,
	JSONRPCErrorResponse,
	JSONRPCSuccessResponse,
	MessageSendParams,
} from "@a2a-js/sdk";
import type { ExecutionEventBusManager, TaskStore } from "@a2a-js/sdk/server";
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
	private tasks: TaskStore;
	private a2aService: A2AService;

	constructor(
		cardGenerator: () => AgentCard,
		taskStore: TaskStore,
		a2aService: A2AService,
		eventBusManager: ExecutionEventBusManager = new DefaultExecutionEventBusManager(),
	) {
		const card = cardGenerator();
		super(card, taskStore, a2aService, eventBusManager);
		this.cardGenerator = cardGenerator;
		this.tasks = taskStore;
		this.a2aService = a2aService;
	}

	async getAgentCard(): Promise<AgentCard> {
		return this.cardGenerator();
	}

	async sendMessage(
		params: MessageSendParams,
		context?: ServerCallContext,
	): ReturnType<DefaultRequestHandler["sendMessage"]> {
		await this.checkMessage(params, context);
		return super.sendMessage(params, context);
	}

	async *sendMessageStream(
		params: MessageSendParams,
		context?: ServerCallContext,
	): ReturnType<DefaultRequestHandler["sendMessageStream"]> {
		await this.checkMessage(params, context);
		yield* super.sendMessageStream(params, context);
	}

	/**
	 * Rejects, before the SDK runs anything, a message the executor cannot
	 * handle and a second run on a task that is still running. Rejecting
	 * later would publish `failed` on the running task's shared event bus
	 * and end the first run's stream.
	 */
	private async checkMessage(
		params: MessageSendParams,
		context?: ServerCallContext,
	): Promise<void> {
		const message = params?.message as Partial<MessageSendParams["message"]>;
		if (
			typeof message !== "object" ||
			message === null ||
			!Array.isArray(message.parts) ||
			typeof message.metadata !== "object" ||
			message.metadata === null
		) {
			throw A2AError.invalidParams(
				"params.message with parts and metadata is required",
			);
		}
		const { taskId } = message;
		// Another caller's task stays "not found" (the SDK's own load says so).
		if (
			taskId &&
			this.a2aService.isRunning(taskId) &&
			(await this.tasks.load(taskId, context))
		) {
			throw A2AError.invalidRequest("Task is already running");
		}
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
	/**
	 * A comment line is written this often while a stream is open, so idle
	 * proxies keep the connection. The SDK client's SSE parser skips lines
	 * that are not `event:`/`data:` or blank.
	 */
	static KEEPALIVE_MS = 15_000;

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
			a2aService, // the executor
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
		const keepalive = setInterval(() => {
			if (!res.writableEnded) res.write(": keepalive\n\n");
		}, A2AController.KEEPALIVE_MS);
		res.on("close", () => {
			clearInterval(keepalive);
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
			clearInterval(keepalive);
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

import type { Request, Response } from "express";
import { clientErrorMessage } from "@/middlewares/error.middleware";
import type { StreamEvent } from "@/types/stream";
import { loggers } from "./logger";

export type SSEStreamOptions = {
	logLabel: string;
	userId: string;
	logContext?: Record<string, unknown>;
	/**
	 * Thread the stream belongs to when it is already known (a follow-up turn
	 * gets no `thread_id` event). A `thread_id` event replaces it.
	 */
	threadId?: string;
	onThreadId?: (threadId: string) => void;
	onThinkingProcess?: (
		threadId: string,
		data: Extract<StreamEvent, { event: "thinking_process" }>["data"],
	) => Promise<void> | void;
	/**
	 * Called once the stream has been fully consumed with no error and no
	 * client-initiated abort — i.e. on successful completion only.
	 */
	onComplete?: () => Promise<void> | void;
	/**
	 * When the client disconnects before the response ended: `true` aborts the
	 * signal given to `setup` and stops consuming the stream (chat). `false`
	 * (default) keeps consuming to the end so the run's end-of-run writes
	 * happen; nothing more is written to the closed response.
	 */
	stopOnDisconnect?: boolean;
	setup: (signal: AbortSignal) => Promise<AsyncIterable<StreamEvent>>;
};

export async function streamEventsToSSE(
	_req: Request,
	res: Response,
	options: SSEStreamOptions,
): Promise<void> {
	res.writeHead(200, {
		"Content-Type": "text/event-stream",
		"Cache-Control": "no-cache",
		Connection: "keep-alive",
		"X-Accel-Buffering": "no", // nginx 버퍼링 비활성화
	});
	res.flushHeaders();
	// After a disconnect the run may keep going; never write to a closed response.
	const write = (chunk: string) => {
		if (!res.destroyed && !res.writableEnded) res.write(chunk);
	};
	write(":ok\n\n");

	const keepaliveInterval = setInterval(() => {
		write(":keepalive\n\n");
	}, 10000); // 10초마다 keepalive 전송

	const abortController = new AbortController();
	let currentThreadId = options.threadId;
	// `req` "close" fires once the request body is consumed, not on
	// disconnect; `res` "close" before the response ended means the client left.
	res.on("close", () => {
		if (res.writableEnded) return;
		if (options.stopOnDisconnect) abortController.abort();
		loggers.intentStream.info(`${options.logLabel} client connection closed`, {
			threadId: currentThreadId,
			userId: options.userId,
			...options.logContext,
		});
	});

	try {
		const stream = await options.setup(abortController.signal);
		for await (const event of stream) {
			if (abortController.signal.aborted) break;

			if (event.event === "thread_id") {
				currentThreadId = event.data.threadId;
				options.onThreadId?.(event.data.threadId);
			} else if (
				event.event === "thinking_process" &&
				currentThreadId &&
				options.onThinkingProcess
			) {
				await options.onThinkingProcess(currentThreadId, event.data);
			}

			write(`event: ${event.event}\ndata: ${JSON.stringify(event.data)}\n\n`);
		}
		if (!abortController.signal.aborted) {
			await options.onComplete?.();
		}
	} catch (error: unknown) {
		const errMsg =
			(error as Error)?.message || `Failed to handle ${options.logLabel}`;
		// Carry the HTTP status (when the error is an AinHttpError) so the client
		// can distinguish e.g. 403 (no permission) from a generic failure — the
		// SSE headers are already sent, so it can't come back as a real status.
		const status = (error as { status?: number })?.status;
		// The error only reaches the client as an SSE event; without this log a
		// failed stream leaves no server-side trace at all.
		loggers.intentStream.error(`${options.logLabel} failed`, {
			userId: options.userId,
			threadId: currentThreadId,
			status,
			error: errMsg,
			...options.logContext,
		});
		// Only an intentional 4xx shows its own message to the client.
		const message = clientErrorMessage(status ?? 500, errMsg);
		write(`event: error\ndata: ${JSON.stringify({ message, status })}\n\n`);
	} finally {
		clearInterval(keepaliveInterval);
		if (!res.writableEnded) res.end();
	}
}

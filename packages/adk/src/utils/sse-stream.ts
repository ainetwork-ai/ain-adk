import { randomUUID } from "node:crypto";
import type { Request, Response } from "express";
import { type ArtifactContentPart, MessageRole } from "@/types/memory";
import type { StreamEvent } from "@/types/stream";
import { loggers } from "./logger";
import { createTextMessage } from "./message";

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

/**
 * Guarantees every SSE stream carries a complete canonical message lifecycle.
 * Producers that already emit message_start → part_delta → message_complete
 * pass through untouched; a bare text_chunk opens a message, and a message
 * left open at the end of the stream is completed from its deltas. Once
 * clients stop reading text_chunk, removing it is a filter here.
 */
export async function* completeCanonicalMessages(
	stream: AsyncIterable<StreamEvent>,
): AsyncGenerator<StreamEvent> {
	let open:
		| {
				messageId: string;
				text: string;
				artifacts: ArtifactContentPart[];
				/** Opened here from text_chunk, so deltas are ours to emit. */
				synthetic: boolean;
		  }
		| undefined;

	for await (const event of stream) {
		if (event.event === "message_start") {
			open = {
				messageId: event.data.messageId,
				text: "",
				artifacts: [],
				synthetic: false,
			};
		} else if (event.event === "message_complete") {
			open = undefined;
		} else if (event.event === "part_delta") {
			if (open) open.text += event.data.delta;
		} else if (event.event === "artifact_ready") {
			open?.artifacts.push(event.data);
		} else if (event.event === "text_chunk" && open?.synthetic !== false) {
			if (!open) {
				open = {
					messageId: randomUUID(),
					text: "",
					artifacts: [],
					synthetic: true,
				};
				yield {
					event: "message_start",
					data: { messageId: open.messageId, role: MessageRole.MODEL },
				};
			}
			open.text += event.data.delta;
			yield {
				event: "part_delta",
				data: {
					messageId: open.messageId,
					partIndex: 0,
					part: { kind: "text" },
					delta: event.data.delta,
				},
			};
		}
		yield event;
	}

	if (open) {
		const message = createTextMessage({
			messageId: open.messageId,
			role: MessageRole.MODEL,
			timestamp: Date.now(),
			text: open.text,
		});
		message.parts.push(...open.artifacts);
		yield { event: "message_complete", data: { message } };
	}
}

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
		const stream = completeCanonicalMessages(
			await options.setup(abortController.signal),
		);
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
		write(
			`event: error\ndata: ${JSON.stringify({ message: errMsg, status })}\n\n`,
		);
	} finally {
		clearInterval(keepaliveInterval);
		if (!res.writableEnded) res.end();
	}
}

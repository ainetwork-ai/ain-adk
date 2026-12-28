import http from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import type { StreamEvent } from "@/types/stream";
import { loggers } from "@/utils/logger";
import { type SSEStreamOptions, streamEventsToSSE } from "@/utils/sse-stream";

const chunk = (delta: string): StreamEvent => ({
	event: "text_chunk",
	data: { delta },
});

const servers: http.Server[] = [];
beforeEach(() => {
	jest.spyOn(loggers.intentStream, "info").mockReturnValue(loggers.intentStream);
});
afterEach(() => {
	jest.restoreAllMocks();
	for (const server of servers.splice(0)) {
		server.closeAllConnections();
		server.close();
	}
});

/** A real HTTP server whose POST /stream runs `streamEventsToSSE` with `setup`. */
async function serve(
	setup: (signal: AbortSignal) => Promise<AsyncIterable<StreamEvent>>,
	options: Partial<SSEStreamOptions> = {},
) {
	const app = express();
	app.use(express.json());
	app.post("/stream", (req, res) =>
		streamEventsToSSE(req, res, {
			logLabel: "test",
			userId: "u1",
			setup,
			...options,
		}),
	);
	const server = http.createServer(app);
	servers.push(server);
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	const { port } = server.address() as AddressInfo;
	return port;
}

function post(port: number) {
	const req = http.request({
		host: "127.0.0.1",
		port,
		path: "/stream",
		method: "POST",
		headers: { "Content-Type": "application/json" },
	});
	req.end(JSON.stringify({ message: "hi" }));
	return req;
}

const waitFor = async (check: () => boolean, ms = 2000) => {
	const until = Date.now() + ms;
	while (!check() && Date.now() < until) {
		await new Promise((r) => setTimeout(r, 10));
	}
};

/** Resolves on the first response chunk containing `marker`, then destroys the request. */
function disconnectAfter(port: number, marker: string) {
	const req = post(port);
	req.on("error", () => {});
	return new Promise<void>((resolve) => {
		req.on("response", (res) => {
			res.on("data", (data: Buffer) => {
				if (data.toString().includes(marker)) {
					req.destroy();
					resolve();
				}
			});
		});
	});
}

/** Counts writes the server attempts on a response that is already closed. */
function countWritesAfterClose() {
	const counter = { count: 0 };
	const original = http.ServerResponse.prototype.write;
	jest
		.spyOn(http.ServerResponse.prototype, "write")
		.mockImplementation(function (this: http.ServerResponse, ...args) {
			if (this.destroyed || this.writableEnded) counter.count++;
			return (original as (...a: unknown[]) => boolean).apply(this, args);
		});
	return counter;
}

/** A promise opened by hand, so the generator waits on the test, not on a timer. */
function gate() {
	let open!: () => void;
	const opened = new Promise<void>((r) => {
		open = r;
	});
	return { open, opened };
}

describe("streamEventsToSSE over HTTP", () => {
	const unhandled: unknown[] = [];
	const onUnhandled = (reason: unknown) => unhandled.push(reason);
	beforeEach(() => {
		unhandled.length = 0;
		process.on("unhandledRejection", onUnhandled);
	});
	afterEach(() => {
		process.off("unhandledRejection", onUnhandled);
	});

	it("stopOnDisconnect: aborts the signal and stops the generator when the client disconnects", async () => {
		let signal: AbortSignal | undefined;
		let stopped = false;
		let yieldedAfterDisconnect = false;
		const port = await serve(
			async (s) => {
				signal = s;
				return (async function* () {
					try {
						yield chunk("first");
						// Waits for the client to go away (or gives up after 2s).
						await new Promise<void>((r) => {
							const timer = setTimeout(r, 2000);
							s.addEventListener("abort", () => {
								clearTimeout(timer);
								r();
							});
						});
						yieldedAfterDisconnect = true;
						yield chunk("second");
					} finally {
						stopped = true;
					}
				})();
			},
			{ stopOnDisconnect: true },
		);

		await disconnectAfter(port, "first");

		await waitFor(() => stopped);
		expect(signal?.aborted).toBe(true);
		expect(stopped).toBe(true);
		expect(yieldedAfterDisconnect).toBe(true);
	});

	it("default: keeps running to completion when the client disconnects, without writing to the closed response", async () => {
		const error = jest
			.spyOn(loggers.intentStream, "error")
			.mockReturnValue(loggers.intentStream);
		const info = loggers.intentStream.info as jest.Mock;
		const writesAfterClose = countWritesAfterClose();
		const onComplete = jest.fn();
		const onThinkingProcess = jest.fn();
		const closed = gate();
		let signal: AbortSignal | undefined;
		let finished = false;
		const port = await serve(
			async (s) => {
				signal = s;
				return (async function* () {
					yield chunk("first");
					await closed.opened;
					yield chunk("second");
					yield {
						event: "thinking_process",
						data: { title: "late", description: "" },
					} as StreamEvent;
					yield chunk("third");
					finished = true;
				})();
			},
			{ threadId: "t1", onComplete, onThinkingProcess },
		);

		await disconnectAfter(port, "first");
		// Let the server see the disconnect before the generator moves on.
		await waitFor(() =>
			info.mock.calls.some(([m]) => String(m).includes("client connection closed")),
		);
		closed.open();

		await waitFor(() => onComplete.mock.calls.length > 0);
		expect(finished).toBe(true);
		expect(signal?.aborted).toBe(false);
		expect(onThinkingProcess).toHaveBeenCalledWith("t1", {
			title: "late",
			description: "",
		});
		expect(onComplete).toHaveBeenCalledTimes(1);
		expect(error).not.toHaveBeenCalled();
		expect(writesAfterClose.count).toBe(0);
		expect(unhandled).toEqual([]);
	});

	it("default: a slot-fill shaped run ends resolved after a mid-stream disconnect", async () => {
		const info = loggers.intentStream.info as jest.Mock;
		const closed = gate();
		const slot = { status: "pending" };
		const port = await serve(async () =>
			(async function* () {
				slot.status = "running";
				yield chunk("step-1");
				await closed.opened;
				yield chunk("step-2");
				yield chunk("step-3");
				slot.status = "resolved";
			})(),
		);

		await disconnectAfter(port, "step-1");
		await waitFor(() =>
			info.mock.calls.some(([m]) => String(m).includes("client connection closed")),
		);
		expect(slot.status).toBe("running");
		closed.open();

		await waitFor(() => slot.status === "resolved");
		expect(slot.status).toBe("resolved");
	});

	it("default: an error after the client left is logged but not written to the closed response", async () => {
		const error = jest
			.spyOn(loggers.intentStream, "error")
			.mockReturnValue(loggers.intentStream);
		const info = loggers.intentStream.info as jest.Mock;
		const writesAfterClose = countWritesAfterClose();
		const closed = gate();
		const port = await serve(async () =>
			(async function* () {
				yield chunk("first");
				await closed.opened;
				throw new Error("boom");
			})(),
		);

		await disconnectAfter(port, "first");
		await waitFor(() =>
			info.mock.calls.some(([m]) => String(m).includes("client connection closed")),
		);
		closed.open();

		await waitFor(() => error.mock.calls.length > 0);
		expect(error).toHaveBeenCalledTimes(1);
		expect(error).toHaveBeenCalledWith(
			"test failed",
			expect.objectContaining({ error: "boom" }),
		);
		// Let the catch/finally run after the log line.
		await new Promise((r) => setImmediate(r));
		expect(writesAfterClose.count).toBe(0);
		expect(unhandled).toEqual([]);
	});

	it.each([
		["default", {}],
		["stopOnDisconnect", { stopOnDisconnect: true }],
	])("does not abort a stream that completes normally (%s)", async (_label, extra) => {
		let signal: AbortSignal | undefined;
		const port = await serve(async (s) => {
			signal = s;
			return (async function* () {
				yield chunk("a");
				await new Promise((r) => setTimeout(r, 50));
				yield chunk("b");
			})();
		}, extra);

		const body = await new Promise<string>((resolve) => {
			post(port).on("response", (res) => {
				let text = "";
				res.on("data", (d: Buffer) => {
					text += d.toString();
				});
				res.on("end", () => resolve(text));
			});
		});
		// The response has ended; give a late "close" a chance to fire.
		await new Promise((r) => setTimeout(r, 50));

		expect(body).toContain('"delta":"a"');
		expect(body).toContain('"delta":"b"');
		expect(signal?.aborted).toBe(false);
	});

	describe("thinking messages", () => {
		const thinking: StreamEvent = {
			event: "thinking_process",
			data: { title: "생각", description: "" },
		};
		const readAll = (port: number) =>
			new Promise<void>((resolve) => {
				post(port).on("response", (res) => {
					res.resume();
					res.on("end", () => resolve());
				});
			});

		it("passes thinking to onThinkingProcess with a seeded thread id and no thread_id event", async () => {
			const onThinkingProcess = jest.fn();
			const port = await serve(
				async () =>
					(async function* () {
						yield thinking;
					})(),
				{ threadId: "existing", onThinkingProcess },
			);
			await readAll(port);
			expect(onThinkingProcess).toHaveBeenCalledWith("existing", thinking.data);
		});

		it("a thread_id event wins over the seeded thread id", async () => {
			const onThinkingProcess = jest.fn();
			const port = await serve(
				async () =>
					(async function* () {
						yield {
							event: "thread_id",
							data: { type: "CHAT", userId: "u1", threadId: "new" },
						} as StreamEvent;
						yield thinking;
					})(),
				{ threadId: "existing", onThinkingProcess },
			);
			await readAll(port);
			expect(onThinkingProcess).toHaveBeenCalledWith("new", thinking.data);
		});

		it("does not pass thinking on without any thread id", async () => {
			const onThinkingProcess = jest.fn();
			const port = await serve(
				async () =>
					(async function* () {
						yield thinking;
					})(),
				{ onThinkingProcess },
			);
			await readAll(port);
			expect(onThinkingProcess).not.toHaveBeenCalled();
		});
	});
});

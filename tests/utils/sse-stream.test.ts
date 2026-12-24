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

describe("streamEventsToSSE over HTTP", () => {
	it("aborts the signal and stops the generator when the client disconnects", async () => {
		let signal: AbortSignal | undefined;
		let stopped = false;
		let yieldedAfterDisconnect = false;
		const port = await serve(async (s) => {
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
		});

		const req = post(port);
		req.on("error", () => {});
		await new Promise<void>((resolve) => {
			req.on("response", (res) => {
				res.on("data", (data: Buffer) => {
					if (data.toString().includes("first")) {
						req.destroy();
						resolve();
					}
				});
			});
		});

		await waitFor(() => stopped);
		expect(signal?.aborted).toBe(true);
		expect(stopped).toBe(true);
		expect(yieldedAfterDisconnect).toBe(true);
	});

	it("does not abort a stream that completes normally", async () => {
		let signal: AbortSignal | undefined;
		const port = await serve(async (s) => {
			signal = s;
			return (async function* () {
				yield chunk("a");
				await new Promise((r) => setTimeout(r, 50));
				yield chunk("b");
			})();
		});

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

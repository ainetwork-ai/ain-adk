/**
 * End to end: a real A2AModule calling a real AINAgent. When the caller stops
 * (closes its stream or aborts its query), the HTTP request is aborted and
 * the receiver cancels the task.
 */
import { createServer, request as httpRequest, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { A2AController } from "@/controllers/a2a.controller";
import { container } from "@/container";
import { AINAgent } from "@/index";
import {
	A2AModule,
	type AuthModule,
	type MemoryModule,
	type ModelModule,
} from "@/modules";
import type { QueryService } from "@/services/query.service";
import type { StreamEvent } from "@/types/stream";
import { signA2AToken } from "@/utils/a2a-auth";
import { loggers } from "@/utils/logger";

// Public development account #0 of Hardhat/Anvil.
const KEY =
	"0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";
const ADDRESS = "0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266";

const until = async (check: () => boolean, ms = 2000) => {
	const end = Date.now() + ms;
	while (!check()) {
		if (Date.now() > end) throw new Error("condition not met in time");
		await new Promise((r) => setTimeout(r, 5));
	}
};

describe("A2A caller stop end to end", () => {
	let server: Server;
	let baseUrl: string;
	let signals: AbortSignal[];
	let mode: "hang" | "finish" | "slow";

	beforeAll(async () => {
		server = createServer();
		await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
		baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	});

	afterAll(async () => {
		server.closeAllConnections();
		await new Promise((r) => server.close(r));
	});

	beforeEach(() => {
		container.reset();
		signals = [];
		mode = "hang";
		jest.spyOn(container, "getQueryService").mockReturnValue({
			handleQuery: (
				_meta: unknown,
				_query: unknown,
				_isA2A: boolean,
				signal: AbortSignal,
			) => {
				signals.push(signal);
				const hang = mode === "hang";
				return (async function* () {
					yield {
						event: "thinking_process",
						data: { title: "working", description: "" },
					};
					if (hang) {
						await new Promise((r) =>
							signal.addEventListener("abort", r, { once: true }),
						);
						return;
					}
					if (mode === "slow") await new Promise((r) => setTimeout(r, 60));
					yield { event: "text_chunk", data: { delta: "answer" } };
				})();
			},
		} as unknown as QueryService);
		for (const logger of [loggers.a2a, loggers.server, loggers.http]) {
			jest.spyOn(logger, "info").mockReturnValue(logger);
			jest.spyOn(logger, "warn").mockReturnValue(logger);
			jest.spyOn(logger, "error").mockReturnValue(logger);
		}
		const agent = new AINAgent(
			{ name: "receiver", description: "receiver", url: baseUrl },
			{
				authModule: {} as AuthModule,
				modelModule: {} as ModelModule,
				memoryModule: {
					getDocumentMemory: () => undefined,
					getScheduleRunMemory: () => undefined,
				} as unknown as MemoryModule,
				a2aModule: new A2AModule({
					auth: "wallet",
					trustedAgents: [ADDRESS],
				}),
			},
		);
		server.removeAllListeners("request");
		server.on("request", agent.app);
	});

	afterEach(() => {
		jest.restoreAllMocks();
		container.reset();
	});

	const running = () =>
		// biome-ignore lint/suspicious/noExplicitAny: inspect private state
		(container.getA2AService() as any).running as Map<string, unknown>;

	/** tasks/get on the receiver, as the calling agent. */
	const storedState = (taskId: string) =>
		new Promise<string>((resolve, reject) => {
			const payload = JSON.stringify({
				jsonrpc: "2.0",
				id: 1,
				method: "tasks/get",
				params: { id: taskId },
			});
			const req = httpRequest(`${baseUrl}/a2a`, {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: `Bearer ${signA2AToken({ privateKey: KEY, aud: `${baseUrl}/a2a`, body: payload })}`,
				},
			});
			req.on("response", (res) => {
				let text = "";
				res.on("data", (c) => {
					text += c;
				});
				res.on("end", () => resolve(JSON.parse(text).result?.status?.state));
			});
			req.on("error", reject);
			req.end(payload);
		});

	const start = async (signal?: AbortSignal) => {
		const module = new A2AModule({ auth: "wallet", privateKey: KEY });
		await module.addA2AConnector({ receiver: baseUrl });
		return module.sendTask({
			connectorName: "receiver",
			message: "ping",
			threadId: "thread-e2e",
			signal,
		});
	};

	it("closing the caller's stream early cancels the remote task", async () => {
		const gen = await start();
		const first = await gen.next();
		expect((first.value as StreamEvent).event).toBe("thinking_process");
		const [taskId] = [...running().keys()];
		await gen.return("");
		await until(() => signals[0]?.aborted === true);
		await until(() => running().size === 0);
		expect(await storedState(taskId)).toBe("canceled");
	});

	it("aborting the caller's query while it waits cancels the remote task promptly", async () => {
		const upstream = new AbortController();
		const gen = await start(upstream.signal);
		await gen.next();
		const [taskId] = [...running().keys()];
		const pending = gen.next();
		const t0 = Date.now();
		upstream.abort();
		await expect(pending).rejects.toThrow();
		expect(Date.now() - t0).toBeLessThan(500);
		await until(() => signals[0]?.aborted === true, 500);
		await until(() => running().size === 0);
		expect(await storedState(taskId)).toBe("canceled");
		// The abort is not retried: one remote run only.
		expect(signals).toHaveLength(1);
	});

	it("a normal completion aborts nothing", async () => {
		mode = "finish";
		const gen = await start(new AbortController().signal);
		let r = await gen.next();
		while (!r.done) r = await gen.next();
		expect(r.value).toContain("answer");
		await new Promise((res) => setTimeout(res, 20));
		expect(signals).toHaveLength(1);
		expect(signals[0].aborted).toBe(false);
	});

	it("the SDK client reads through keep-alive comments", async () => {
		const original = A2AController.KEEPALIVE_MS;
		A2AController.KEEPALIVE_MS = 5;
		try {
			mode = "slow";
			const gen = await start();
			const events: StreamEvent[] = [];
			let r = await gen.next();
			while (!r.done) {
				events.push(r.value);
				r = await gen.next();
			}
			expect(events.map((e) => e.event)).toEqual([
				"thinking_process",
				"text_chunk",
			]);
			expect(r.value).toContain("answer");
		} finally {
			A2AController.KEEPALIVE_MS = original;
		}
	});
});

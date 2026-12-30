/**
 * Cancelling A2A tasks over real HTTP: tasks/cancel and an early close of a
 * message/stream response abort the running query; a normal end does not.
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
import { signA2AToken } from "@/utils/a2a-auth";
import { loggers } from "@/utils/logger";

// Public development accounts #0 (A) and #1 (B) of Hardhat/Anvil.
const KEY_A =
	"0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";
const ADDRESS_A = "0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266";
const KEY_B =
	"0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d";
const ADDRESS_B = "0x70997970c51812dc3a010c7d01b50e0d17dc79c8";

const TASK_NOT_FOUND = -32001;

// biome-ignore lint/suspicious/noExplicitAny: JSON-RPC payloads
type Json = any;

const until = async (check: () => boolean, ms = 2000) => {
	const end = Date.now() + ms;
	while (!check()) {
		if (Date.now() > end) throw new Error("condition not met in time");
		await new Promise((r) => setTimeout(r, 5));
	}
};

describe("A2A task cancellation", () => {
	let server: Server;
	let baseUrl: string;
	let signals: AbortSignal[];
	/** How the fake query behaves: "hang" waits for an abort, "finish" answers at once. */
	let mode: "hang" | "finish";
	let rpcId = 0;

	beforeAll(async () => {
		server = createServer();
		await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
		baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	});

	afterAll(async () => {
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
			{ name: "t", description: "t", url: baseUrl },
			{
				authModule: {} as AuthModule,
				modelModule: {} as ModelModule,
				memoryModule: {
					getDocumentMemory: () => undefined,
					getScheduleRunMemory: () => undefined,
				} as unknown as MemoryModule,
				a2aModule: new A2AModule({
					auth: "wallet",
					trustedAgents: [ADDRESS_A, ADDRESS_B],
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

	const body = (method: string, params: unknown) =>
		JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params });

	const send = (key: string, payload: string) =>
		httpRequest(`${baseUrl}/a2a`, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: `Bearer ${signA2AToken({ privateKey: key, aud: `${baseUrl}/a2a`, body: payload })}`,
			},
		});

	const rpc = (key: string, method: string, params: unknown) =>
		new Promise<Json>((resolve, reject) => {
			const payload = body(method, params);
			const req = send(key, payload);
			req.on("response", (res) => {
				let text = "";
				res.on("data", (c) => {
					text += c;
				});
				res.on("end", () => resolve(JSON.parse(text)));
			});
			req.on("error", reject);
			req.end(payload);
		});

	const message = (text: string, extra: Record<string, unknown> = {}) => ({
		message: {
			...extra,
			kind: "message",
			messageId: `m-${text}-${rpcId}-${Math.random()}`,
			role: "user",
			contextId: "thread-b",
			metadata: { type: "CHAT" },
			parts: [{ kind: "text", text }],
		},
	});

	/**
	 * Opens a message/stream. `onEvent` gets each SSE event (the JSON-RPC
	 * result) and may return "close" to drop the connection early.
	 */
	const stream = (
		key: string,
		onEvent: (result: Json) => undefined | "close",
		method = "message/stream",
		params: unknown = message("q"),
	) =>
		new Promise<Json[]>((resolve, reject) => {
			const payload = body(method, params);
			const events: Json[] = [];
			const req = send(key, payload);
			req.on("response", (res) => {
				let buffer = "";
				res.on("data", (chunk) => {
					buffer += chunk;
					let i = buffer.indexOf("\n\n");
					while (i >= 0) {
						const block = buffer.slice(0, i);
						buffer = buffer.slice(i + 2);
						const data = block
							.split("\n")
							.find((l) => l.startsWith("data: "));
						if (data) {
							const parsed = JSON.parse(data.slice(6));
							const result = parsed.result ?? parsed;
							events.push(result);
							if (onEvent(result) === "close") {
								req.destroy();
								resolve(events);
								return;
							}
						}
						i = buffer.indexOf("\n\n");
					}
				});
				res.on("end", () => resolve(events));
			});
			req.on("error", (e) => {
				if (!req.destroyed) reject(e);
			});
			req.end(payload);
		});

	const taskIdOf = (result: Json): string =>
		result.kind === "task" ? result.id : result.taskId;

	it("tasks/cancel aborts the running query and ends the stream with one canceled status", async () => {
		let cancel: Promise<Json> | undefined;
		const events = await stream(KEY_B, (result) => {
			if (!cancel) cancel = rpc(KEY_B, "tasks/cancel", { id: taskIdOf(result) });
			return undefined;
		});
		const canceled = await cancel;
		expect(canceled.result?.status?.state).toBe("canceled");
		expect(signals).toHaveLength(1);
		expect(signals[0].aborted).toBe(true);

		const states = events
			.filter((e) => e.kind === "status-update")
			.map((e) => e.status.state);
		expect(states.filter((s) => s === "canceled")).toHaveLength(1);
		expect(states).not.toContain("completed");
		expect(states).not.toContain("failed");
		expect(events.at(-1)).toMatchObject({
			kind: "status-update",
			final: true,
			status: { state: "canceled" },
		});

		await until(() => running().size === 0);
		const stored = await rpc(KEY_B, "tasks/get", { id: canceled.result.id });
		expect(stored.result.status.state).toBe("canceled");
	});

	it("an early close of the message/stream response aborts the task and stores it as canceled", async () => {
		let taskId = "";
		await stream(KEY_B, (result) => {
			taskId = taskIdOf(result);
			return "close";
		});
		await until(() => signals[0]?.aborted === true);
		await until(() => running().size === 0);
		const stored = await rpc(KEY_B, "tasks/get", { id: taskId });
		expect(stored.result.status.state).toBe("canceled");
	});

	it("a normal end aborts nothing and leaves no running entry (stream and send)", async () => {
		mode = "finish";
		const events = await stream(KEY_B, () => undefined);
		expect(events.at(-1)?.status?.state).toBe("completed");
		const sent = await rpc(KEY_B, "message/send", message("again"));
		expect(sent.result.status.state).toBe("completed");
		await new Promise((r) => setTimeout(r, 20));
		expect(signals).toHaveLength(2);
		expect(signals.every((s) => !s.aborted)).toBe(true);
		expect(running().size).toBe(0);
	});

	it("another caller's tasks/cancel is task-not-found and aborts nothing", async () => {
		let taskId = "";
		let resolveId: (id: string) => void = () => undefined;
		const started = new Promise<string>((r) => {
			resolveId = r;
		});
		const events = stream(KEY_B, (result) => {
			taskId ||= taskIdOf(result);
			resolveId(taskId);
			return undefined;
		});
		await started;
		const intrusion = await rpc(KEY_A, "tasks/cancel", { id: taskId });
		expect(intrusion.error?.code).toBe(TASK_NOT_FOUND);
		expect(signals[0].aborted).toBe(false);
		const own = await rpc(KEY_B, "tasks/cancel", { id: taskId });
		expect(own.result?.status?.state).toBe("canceled");
		expect(signals[0].aborted).toBe(true);
		await events;
	});

	/** Starts B's task as a message/stream and resolves with its task id. */
	const startTaskOfB = () => {
		let resolveId: (id: string) => void = () => undefined;
		const started = new Promise<string>((r) => {
			resolveId = r;
		});
		const events = stream(KEY_B, (result) => {
			resolveId(taskIdOf(result));
			return undefined;
		});
		return { started, events };
	};

	it("refuses a second run on a task that is still running, leaving the first intact", async () => {
		const first = startTaskOfB();
		const taskId = await first.started;

		const second = await stream(KEY_B, () => undefined, "message/stream", {
			...message("again", { taskId }),
		});
		expect(second.at(-1)?.error?.code).toBe(-32600);
		expect(second.at(-1)?.error?.message).toBe("Task is already running");
		const sent = await rpc(KEY_B, "message/send", message("again", { taskId }));
		expect(sent.error?.code).toBe(-32600);

		expect(signals).toHaveLength(1);
		expect(signals[0].aborted).toBe(false);
		expect(running().size).toBe(1);
		const stored = await rpc(KEY_B, "tasks/get", { id: taskId, historyLength: 10 });
		expect(stored.result.status.state).not.toBe("failed");

		const canceled = await rpc(KEY_B, "tasks/cancel", { id: taskId });
		expect(canceled.result.status.state).toBe("canceled");
		expect(signals[0].aborted).toBe(true);
		await first.events;
		await until(() => running().size === 0);
	});

	it("still answers task-not-found when another caller names a running task", async () => {
		const first = startTaskOfB();
		const taskId = await first.started;
		const r = await rpc(KEY_A, "message/send", message("x", { taskId }));
		expect(r.error?.code).toBe(TASK_NOT_FOUND);
		await rpc(KEY_B, "tasks/cancel", { id: taskId });
		await first.events;
	});

	it("closing a tasks/resubscribe stream does not cancel the task", async () => {
		const first = startTaskOfB();
		const taskId = await first.started;
		await stream(KEY_B, () => "close", "tasks/resubscribe", { id: taskId });
		await new Promise((r) => setTimeout(r, 30));
		expect(signals[0].aborted).toBe(false);
		expect(running().size).toBe(1);
		await rpc(KEY_B, "tasks/cancel", { id: taskId });
		await first.events;
	});

	it.each([
		["no message", {}],
		["no parts", { message: { kind: "message", messageId: "m", role: "user", metadata: {} } }],
		[
			"no metadata",
			{
				message: {
					kind: "message",
					messageId: "m",
					role: "user",
					parts: [{ kind: "text", text: "q" }],
				},
			},
		],
	])("rejects a message/send with %s as invalid params, with a fixed text", async (_n, params) => {
		const r = await rpc(KEY_B, "message/send", params);
		expect(r.error?.code).toBe(-32602);
		expect(r.error?.message).not.toMatch(/Cannot|undefined/);
		expect(signals).toHaveLength(0);
	});

	it("sends a keep-alive comment while a stream waits, and stops at its end", async () => {
		const original = A2AController.KEEPALIVE_MS;
		A2AController.KEEPALIVE_MS = 10;
		try {
			const payload = body("message/stream", message("q"));
			const req = send(KEY_B, payload);
			let raw = "";
			const ended = new Promise<void>((resolve) => {
				req.on("response", (res) => {
					res.on("data", (c) => {
						raw += c;
					});
					res.on("end", resolve);
				});
			});
			req.end(payload);
			await until(() => raw.split(": keepalive\n\n").length > 3);
			const [taskId] = [...running().keys()];
			await rpc(KEY_B, "tasks/cancel", { id: taskId });
			await ended;
			expect(raw).toContain('"state":"canceled"');
		} finally {
			A2AController.KEEPALIVE_MS = original;
		}
	});
});

import request from "supertest";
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

const MANIFEST = { name: "t", description: "t", url: "https://agent.example" };
const AUD = "https://agent.example/a2a";

const TASK_NOT_FOUND = -32001;

const message = (text: string, extra: Record<string, unknown> = {}) => ({
	kind: "message",
	messageId: `m-${text}`,
	role: "user",
	contextId: "thread-b",
	metadata: { type: "CHAT" },
	parts: [{ kind: "text", text }],
	...extra,
});

describe("A2A task ownership (wallet auth)", () => {
	let agent: AINAgent;
	let release: () => void;
	let id = 0;

	beforeEach(() => {
		container.reset();
		let resolveHeld: () => void = () => undefined;
		const held = new Promise<void>((r) => {
			resolveHeld = r;
		});
		release = resolveHeld;
		jest.spyOn(container, "getQueryService").mockReturnValue({
			handleQuery: () =>
				(async function* () {
					await held;
					yield { event: "text_chunk", data: { delta: "B's answer" } };
				})(),
		} as unknown as QueryService);
		for (const logger of [loggers.a2a, loggers.server]) {
			jest.spyOn(logger, "info").mockReturnValue(logger);
			jest.spyOn(logger, "warn").mockReturnValue(logger);
			jest.spyOn(logger, "error").mockReturnValue(logger);
		}
		agent = new AINAgent(
			MANIFEST,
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
	});

	afterEach(() => {
		release();
		jest.restoreAllMocks();
		container.reset();
	});

	const rpc = async (key: string, method: string, params: unknown) => {
		const body = JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params });
		const token = signA2AToken({ privateKey: key, aud: AUD, body });
		const r = await request(agent.app)
			.post("/a2a")
			.set("Content-Type", "application/json")
			.set("Authorization", `Bearer ${token}`)
			.send(body);
		return r.body;
	};

	/** B starts a task that stays in flight until release(). */
	const startTaskOfB = async (): Promise<string> => {
		const r = await rpc(KEY_B, "message/send", {
			message: message("B's secret question"),
			configuration: { blocking: false },
		});
		expect(r.result?.kind).toBe("task");
		return r.result.id;
	};

	const taskOfB = async (taskId: string) =>
		(await rpc(KEY_B, "tasks/get", { id: taskId, historyLength: 100 })).result;

	it("hides B's task from A's tasks/get", async () => {
		const taskId = await startTaskOfB();
		const r = await rpc(KEY_A, "tasks/get", { id: taskId, historyLength: 10 });
		expect(r.result).toBeUndefined();
		expect(r.error?.code).toBe(TASK_NOT_FOUND);
		expect(JSON.stringify(r)).not.toContain("secret");
	});

	it("does not let A send into B's task or read its history", async () => {
		const taskId = await startTaskOfB();
		const before = await taskOfB(taskId);
		const r = await rpc(KEY_A, "message/send", {
			message: message("A's intrusion", { taskId }),
		});
		expect(r.error?.code).toBe(TASK_NOT_FOUND);
		expect(JSON.stringify(r)).not.toContain("secret");
		const after = await taskOfB(taskId);
		expect(after.history).toEqual(before.history);
		expect(JSON.stringify(after)).not.toContain("intrusion");
	});

	it("does not let A cancel B's task", async () => {
		const taskId = await startTaskOfB();
		const r = await rpc(KEY_A, "tasks/cancel", { id: taskId });
		expect(r.error?.code).toBe(TASK_NOT_FOUND);
		expect((await taskOfB(taskId)).status.state).not.toBe("canceled");
	});

	it("still shows B its own task, through to completion", async () => {
		const taskId = await startTaskOfB();
		expect((await taskOfB(taskId)).id).toBe(taskId);
		release();
		await new Promise((r) => setTimeout(r, 20));
		const done = await taskOfB(taskId);
		expect(done.status.state).toBe("completed");
		expect(JSON.stringify(done.status)).toContain("B's answer");
	});

	it("stores the verified address in the task metadata, not the claimed agentId", async () => {
		const r = await rpc(KEY_B, "message/send", {
			message: message("q", { metadata: { type: "CHAT", agentId: ADDRESS_A } }),
			configuration: { blocking: false },
		});
		expect(r.result.metadata.agentId).toBe(ADDRESS_B);
		expect((await taskOfB(r.result.id)).metadata.agentId).toBe(ADDRESS_B);
	});
});

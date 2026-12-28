import type { MessageSendParams } from "@a2a-js/sdk";
import { A2AModule } from "@/modules/a2a/a2a.module";
import { A2AConnector } from "@/modules/a2a/a2a.connector";
import { loggers } from "@/utils/logger";

const THREAD_ID = "thread-1";

/** Registers connector `name` whose remote replays `events` per call. */
function addConnector(
	module: A2AModule,
	name: string,
	events: (call: number) => unknown[],
	sent: Array<{ connector: string; params: MessageSendParams }>,
) {
	const connector = new A2AConnector(name, `http://${name}`);
	let call = 0;
	connector.client = {
		sendMessageStream: async function* (params: MessageSendParams) {
			sent.push({ connector: name, params });
			yield* events(call++);
		},
	} as unknown as A2AConnector["client"];
	// biome-ignore lint/suspicious/noExplicitAny: seed private connector map
	(module as any).a2aConnectors.set(name, connector);
}

const send = async (module: A2AModule, connectorName: string) => {
	for await (const _ of module.sendTask({
		connectorName,
		message: "q",
		threadId: THREAD_ID,
	})) {
	}
};

const status = (state: string, final: boolean, text?: string) => ({
	kind: "status-update",
	taskId: "task-A",
	contextId: THREAD_ID,
	final,
	status: {
		state,
		message: text
			? {
					kind: "message",
					role: "agent",
					messageId: "m",
					parts: [{ kind: "text", text }],
				}
			: undefined,
	},
});

const tracked = (module: A2AModule) =>
	// biome-ignore lint/suspicious/noExplicitAny: read private task map
	(module as any).a2aTasks.get(`A|${THREAD_ID}`);

describe("A2AModule task tracking", () => {
	let errorSpy: jest.SpyInstance;
	beforeEach(() => {
		errorSpy = jest.spyOn(loggers.a2a, "error").mockReturnValue(loggers.a2a);
	});
	afterEach(() => errorSpy.mockRestore());

	it("task ids of two connectors on one thread do not overwrite each other", async () => {
		const module = new A2AModule();
		const sent: Array<{ connector: string; params: MessageSendParams }> = [];
		for (const name of ["A", "B"]) {
			addConnector(module, name, () => [{ kind: "task", id: `task-${name}` }], sent);
		}

		await send(module, "A");
		await send(module, "B");
		await send(module, "A");

		const last = sent.at(-1);
		expect(last?.connector).toBe("A");
		expect(last?.params.message.taskId).toBe("task-A");
		expect(last?.params.message.contextId).toBe(THREAD_ID);
	});

	it("input-required keeps the task id for the next call", async () => {
		const module = new A2AModule();
		const sent: Array<{ connector: string; params: MessageSendParams }> = [];
		addConnector(
			module,
			"A",
			() => [{ kind: "task", id: "task-A" }, status("input-required", true, "더 알려줘")],
			sent,
		);
		await send(module, "A");
		await send(module, "A");
		expect(sent[1].params.message.taskId).toBe("task-A");
	});

	it("completed clears the task id", async () => {
		const module = new A2AModule();
		const sent: Array<{ connector: string; params: MessageSendParams }> = [];
		addConnector(
			module,
			"A",
			() => [{ kind: "task", id: "task-A" }, status("completed", true, "답")],
			sent,
		);
		await send(module, "A");
		expect(tracked(module)).toBeUndefined();
		await send(module, "A");
		expect(sent[1].params.message.taskId).toBeUndefined();
	});

	it.each(["failed", "rejected", "canceled"])(
		"terminal %s → throws with the status text, clears the task id, no retry",
		async (state) => {
			const module = new A2AModule();
			const sent: Array<{ connector: string; params: MessageSendParams }> = [];
			addConnector(
				module,
				"A",
				() => [{ kind: "task", id: "task-A" }, status(state, true, "DB 연결 실패")],
				sent,
			);
			await expect(send(module, "A")).rejects.toThrow(
				new RegExp(`${state}.*DB 연결 실패`),
			);
			expect(sent).toHaveLength(1);
			expect(tracked(module)).toBeUndefined();
		},
	);

	it("a Task result in a failed state also throws", async () => {
		const module = new A2AModule();
		const sent: Array<{ connector: string; params: MessageSendParams }> = [];
		addConnector(
			module,
			"A",
			() => [{ kind: "task", id: "task-A", status: { state: "failed" } }],
			sent,
		);
		await expect(send(module, "A")).rejects.toThrow("failed");
		expect(tracked(module)).toBeUndefined();
	});

	it("early close clears the task id so the next call sends none", async () => {
		const module = new A2AModule();
		const sent: Array<{ connector: string; params: MessageSendParams }> = [];
		addConnector(
			module,
			"A",
			() => [
				{ kind: "task", id: "task-A" },
				status("working", false, '{"title":"분석 중","description":""}'),
				status("working", false, '{"title":"아직","description":""}'),
				status("completed", true, "답"),
			],
			sent,
		);
		const gen = module.sendTask({
			connectorName: "A",
			message: "q",
			threadId: THREAD_ID,
		});
		await gen.next();
		await gen.return("");
		expect(tracked(module)).toBeUndefined();
		await send(module, "A");
		expect(sent[1].params.message.taskId).toBeUndefined();
	});
});

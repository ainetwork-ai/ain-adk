import type { MemoryModule, ModelModule } from "@/modules";
import { QueryService } from "@/services/query.service";
import { IntentFulfillService } from "@/services/intents/fulfill.service";
import { IntentTriggerService } from "@/services/intents/trigger.service";
import type { ToolCallingService } from "@/services/tool-calling.service";
import { MessageRole, type ThreadObject, ThreadType } from "@/types/memory";
import type { ContextMessage, TurnContext } from "@/types/model-context";
import { loggers } from "@/utils/logger";

const document = {
	documentId: "doc-1",
	userId: "u1",
	title: "파빌리온 2026-07-12",
	format: "MARKDOWN",
	content: "일지 본문입니다.",
	source: "MANUAL",
	version: 1,
	createdAt: "t0",
	updatedAt: "t1",
};

function makeHarness() {
	const thread: ThreadObject = {
		type: ThreadType.CHAT,
		userId: "u1",
		threadId: "t1",
		title: "T",
		messages: [],
	} as unknown as ThreadObject;

	const addMessagesToThread = jest.fn(async () => undefined);
	const memoryModule = {
		getThreadMemory: () => ({
			getThread: jest.fn(async () => thread),
			addMessagesToThread,
		}),
		getDocumentMemory: () => ({ getDocument: jest.fn(async () => document) }),
	} as unknown as MemoryModule;

	const intentTriggerService = {
		intentTriggering: jest.fn(async () => ({
			intents: [{ subquery: "재작성된 짧은 질문" }],
		})),
	} as unknown as IntentTriggerService;

	let messagesSnapshotAtTrigger: number | undefined;
	(intentTriggerService.intentTriggering as jest.Mock).mockImplementation(
		async () => {
			messagesSnapshotAtTrigger = thread.messages.length;
			return {
				intents: [{ subquery: "재작성된 짧은 질문" }],
			};
		},
	);

	let threadMessagesAtFulfill: string[] = [];
	let turnAtFulfill: TurnContext | undefined;
	const intentFulfillService = {
		intentFulfill: jest.fn(
			(
				_intents,
				fulfillThread: ThreadObject,
				_query,
				turn: TurnContext,
			) => {
				threadMessagesAtFulfill = fulfillThread.messages.map(
					(m) => (m as { parts: Array<{ text: string }> }).parts[0].text,
				);
				turnAtFulfill = turn;
				return (async function* () {})();
			},
		),
	} as unknown as IntentFulfillService;

	const service = new QueryService(
		{} as unknown as ModelModule, // 기존 스레드 → generateTitle 미호출
		memoryModule,
		intentTriggerService,
		intentFulfillService,
	);

	return {
		service,
		thread,
		addMessagesToThread,
		intentFulfillService,
		getMessagesSnapshotAtTrigger: () => messagesSnapshotAtTrigger,
		getThreadMessagesAtFulfill: () => threadMessagesAtFulfill,
		getTurnAtFulfill: () => turnAtFulfill,
	};
}

async function drain(gen: AsyncGenerator<unknown>) {
	for await (const _ of gen) {
		// drain
	}
}

describe("QueryService.handleQuery with documentIds", () => {
	it("persists documentIds on the user message metadata", async () => {
		const h = makeHarness();
		await drain(
			h.service.handleQuery(
				{ type: ThreadType.CHAT, userId: "u1", threadId: "t1" },
				{
					query: "문서를 참고해서 답해줘.",
					displayQuery: "로그북에 대해 대화해보기",
					documentIds: ["doc-1"],
				},
			),
		);
		const persisted = h.addMessagesToThread.mock.calls[0][2][0];
		expect(persisted.role).toBe(MessageRole.USER);
		expect(persisted.metadata.documentIds).toEqual(["doc-1"]);
	});

	it("passes document context to fulfillment as turn context, not on the thread", async () => {
		const h = makeHarness();
		await drain(
			h.service.handleQuery(
				{ type: ThreadType.CHAT, userId: "u1", threadId: "t1" },
				{
					query: "문서를 참고해서 답해줘.",
					displayQuery: "로그북에 대해 대화해보기",
					documentIds: ["doc-1"],
				},
			),
		);
		// 트리거 시점에는 주입 전 (히스토리 0개)
		expect(h.getMessagesSnapshotAtTrigger()).toBe(0);
		// 문서 블록은 turn 으로 넘어가고 스레드에는 들어가지 않는다
		const attached = h.getTurnAtFulfill()?.attachedDocuments;
		expect(attached).toContain("일지 본문입니다.");
		expect(attached).toContain("[첨부 문서 1] 제목: 파빌리온 2026-07-12");
		expect(h.getTurnAtFulfill()?.priorResults).toEqual([]);
		expect(h.getThreadMessagesAtFulfill().join("\n")).not.toContain(
			"일지 본문입니다.",
		);
	});

	it("does not inject anything without documentIds (regression)", async () => {
		const h = makeHarness();
		await drain(
			h.service.handleQuery(
				{ type: ThreadType.CHAT, userId: "u1", threadId: "t1" },
				{ query: "그냥 일반 질문" },
			),
		);
		expect(h.getThreadMessagesAtFulfill()).toEqual([]);
		expect(h.getTurnAtFulfill()?.attachedDocuments).toBeUndefined();
		const persisted = h.addMessagesToThread.mock.calls[0][2][0];
		expect(persisted.metadata.documentIds).toBeUndefined();
	});

	it("ignores a non-array documentIds value from the request body", async () => {
		const h = makeHarness();
		await drain(
			h.service.handleQuery(
				{ type: ThreadType.CHAT, userId: "u1", threadId: "t1" },
				{
					query: "질문",
					// simulates a malformed, untyped request body
					documentIds: "abc" as unknown as string[],
				},
			),
		);
		expect(h.getThreadMessagesAtFulfill()).toEqual([]);
		const persisted = h.addMessagesToThread.mock.calls[0][2][0];
		expect(persisted.metadata.documentIds).toBeUndefined();
	});
});

describe("QueryService.handleQuery abort on an existing thread", () => {
	it("persists no user message when aborted during routing", async () => {
		const h = makeHarness();
		const controller = new AbortController();
		(
			h.service as unknown as {
				intentTriggerService: { intentTriggering: jest.Mock };
			}
		).intentTriggerService.intentTriggering.mockImplementation(async () => {
			controller.abort();
			return { intents: [{ subquery: "q" }] };
		});
		const events: unknown[] = [];
		for await (const event of h.service.handleQuery(
			{ type: ThreadType.CHAT, userId: "u1", threadId: "t1" },
			{ query: "q" },
			undefined,
			controller.signal,
		)) {
			events.push(event);
		}
		expect(events).toEqual([]);
		expect(h.addMessagesToThread).not.toHaveBeenCalled();
		expect(h.intentFulfillService.intentFulfill).not.toHaveBeenCalled();
	});
});

describe("QueryService.handleQuery model context", () => {
	it("passes projected history without thinking labels to the model", async () => {
		const thread: ThreadObject = {
			type: ThreadType.CHAT,
			userId: "u1",
			threadId: "t1",
			title: "T",
			messages: [
				{
					messageId: "m0",
					role: MessageRole.USER,
					timestamp: 1,
					content: { type: "text", parts: ["이전 질문"] },
				},
				{
					messageId: "m1",
					role: MessageRole.MODEL,
					timestamp: 2,
					content: { type: "text", parts: ["[thinking] 도구 호출 라벨"] },
					metadata: { isThinking: true },
				},
			],
		} as unknown as ThreadObject;
		const memoryModule = {
			getThreadMemory: () => ({
				getThread: jest.fn(async () => thread),
				addMessagesToThread: jest.fn(async () => undefined),
			}),
			getDocumentMemory: () => undefined,
			getAgentMemory: () => undefined,
		} as unknown as MemoryModule;
		const generateMessages = jest.fn(() => []);
		const modelModule = {
			getModel: () => ({ generateMessages }),
		} as unknown as ModelModule;
		const toolCallingService = {
			getTools: jest.fn(async () => []),
			run: jest.fn(async function* () {
				yield { event: "text_chunk", data: { delta: "답변" } };
				return { toolCallsExecuted: 0 };
			}),
		} as unknown as ToolCallingService;
		const intentTriggerService = {
			intentTriggering: jest.fn(async () => ({
				intents: [{ subquery: "새 질문" }],
			})),
		} as unknown as IntentTriggerService;
		const service = new QueryService(
			modelModule,
			memoryModule,
			intentTriggerService,
			new IntentFulfillService(modelModule, memoryModule, toolCallingService),
		);

		await drain(
			service.handleQuery(
				{ type: ThreadType.CHAT, userId: "u1", threadId: "t1" },
				{ query: "새 질문" },
			),
		);

		expect(generateMessages).toHaveBeenCalledTimes(1);
		const { history } = (
			generateMessages.mock.calls[0] as unknown as [
				{ history: ContextMessage[] },
			]
		)[0];
		const texts = history.map((m) => m.text);
		expect(texts).toContain("이전 질문");
		expect(texts.join("\n")).not.toContain("도구 호출 라벨");
	});
});

describe("QueryService.handleQuery on a new thread", () => {
	function makeNewThreadHarness() {
		const fetchGates: Array<() => void> = [];
		const fetch = jest.fn(
			() =>
				new Promise<{ content: string }>((resolve) => {
					fetchGates.push(() => resolve({ content: "" }));
				}),
		);
		const modelModule = {
			getModel: () => ({ fetch, generateMessages: (p: unknown) => [p] }),
			getModelOptions: () => ({}),
		} as unknown as ModelModule;
		const createThread = jest.fn(async () => undefined);
		const addMessagesToThread = jest.fn(async () => undefined);
		const memoryModule = {
			getThreadMemory: () => ({ createThread, addMessagesToThread }),
			getAgentMemory: () => undefined,
			getDocumentMemory: () => undefined,
			getIntentMemory: () => ({
				listIntents: async () => [
					{ id: "a", name: "a", description: "a", status: "active" },
				],
				getIntentByName: async () => undefined,
			}),
		} as unknown as MemoryModule;
		const intentFulfillService = {
			intentFulfill: jest.fn(async function* () {
				yield { event: "text_chunk", data: { delta: "답변" } };
			}),
		} as unknown as IntentFulfillService;
		const service = new QueryService(
			modelModule,
			memoryModule,
			new IntentTriggerService(modelModule, memoryModule, "multi"),
			intentFulfillService,
		);
		return {
			service,
			fetch,
			fetchGates,
			createThread,
			addMessagesToThread,
			intentFulfillService,
		};
	}

	let warn: jest.SpyInstance;
	beforeEach(() => {
		warn = jest
			.spyOn(loggers.intent, "warn")
			.mockImplementation(() => loggers.intent);
	});
	afterEach(() => warn.mockRestore());

	it("starts title generation and routing together on a new thread", async () => {
		const h = makeNewThreadHarness();
		const done = drain(
			h.service.handleQuery(
				{ type: ThreadType.CHAT, userId: "u1" },
				{ query: "새 질문" },
			),
		);
		await new Promise((r) => setImmediate(r));
		expect(h.fetch).toHaveBeenCalledTimes(2);
		for (const open of h.fetchGates) open();
		await done;
	});

	it("spends no model call on a title for an A2A thread", async () => {
		const h = makeNewThreadHarness();
		const query = `${"객실 점유율 ".repeat(20)}알려줘`;
		const done = drain(
			h.service.handleQuery(
				{ type: ThreadType.CHAT, userId: "peer" },
				{ query },
				true,
			),
		);
		await new Promise((r) => setImmediate(r));
		expect(h.fetch).toHaveBeenCalledTimes(1); // routing only
		for (const open of h.fetchGates) open();
		await done;
		expect(JSON.stringify(h.createThread.mock.calls[0])).toContain(
			`"${query.slice(0, 50)}"`,
		);
	});

	it("passes the abort signal to title generation and routing", async () => {
		const h = makeNewThreadHarness();
		const signal = new AbortController().signal;
		const done = drain(
			h.service.handleQuery(
				{ type: ThreadType.CHAT, userId: "u1" },
				{ query: "새 질문" },
				undefined,
				signal,
			),
		);
		await new Promise((r) => setImmediate(r));
		for (const open of h.fetchGates) open();
		await done;
		const signals = h.fetch.mock.calls.map(
			(c) => ((c as unknown[])[1] as { signal?: AbortSignal }).signal,
		);
		expect(signals).toEqual([signal, signal]);
	});

	it("ends quietly when aborted while routing: no thread, no message, no events", async () => {
		const h = makeNewThreadHarness();
		const controller = new AbortController();
		const events: unknown[] = [];
		const collect = (async () => {
			for await (const event of h.service.handleQuery(
				{ type: ThreadType.CHAT, userId: "u1" },
				{ query: "새 질문" },
				undefined,
				controller.signal,
			)) {
				events.push(event);
			}
		})();
		await new Promise((r) => setImmediate(r));
		controller.abort();
		for (const open of h.fetchGates) open();
		await collect;
		expect(events).toEqual([]);
		expect(h.createThread).not.toHaveBeenCalled();
		expect(h.addMessagesToThread).not.toHaveBeenCalled();
		expect(h.intentFulfillService.intentFulfill).not.toHaveBeenCalled();
	});

	it("creates no workflow thread with a given title when aborted while routing", async () => {
		const h = makeNewThreadHarness();
		const controller = new AbortController();
		const events: unknown[] = [];
		const collect = (async () => {
			for await (const event of h.service.handleQuery(
				{ type: ThreadType.WORKFLOW, userId: "u1", title: "주간 보고" },
				{ query: "새 질문" },
				undefined,
				controller.signal,
			)) {
				events.push(event);
			}
		})();
		await new Promise((r) => setImmediate(r));
		controller.abort();
		for (const open of h.fetchGates) open();
		await collect;
		expect(events).toEqual([]);
		expect(h.createThread).not.toHaveBeenCalled();
		expect(h.fetch).toHaveBeenCalledTimes(1); // routing only, no title call
	});

	it("ends quietly when routing throws because of the abort", async () => {
		const h = makeNewThreadHarness();
		const controller = new AbortController();
		h.fetch.mockImplementation(async () => {
			controller.abort();
			throw new Error("Request was aborted.");
		});
		const errorSpy = jest
			.spyOn(loggers.intent, "error")
			.mockImplementation(() => loggers.intent);
		const events: unknown[] = [];
		for await (const event of h.service.handleQuery(
			{ type: ThreadType.CHAT, userId: "u1" },
			{ query: "새 질문" },
			undefined,
			controller.signal,
		)) {
			events.push(event);
		}
		errorSpy.mockRestore();
		expect(events).toEqual([]);
		expect(h.createThread).not.toHaveBeenCalled();
		expect(h.addMessagesToThread).not.toHaveBeenCalled();
	});

	it("still propagates a routing error when not aborted", async () => {
		const h = makeNewThreadHarness();
		h.fetch.mockImplementation(async () => {
			throw new Error("router down");
		});
		const errorSpy = jest
			.spyOn(loggers.intent, "error")
			.mockImplementation(() => loggers.intent);
		await expect(
			drain(
				h.service.handleQuery(
					{ type: ThreadType.CHAT, userId: "u1" },
					{ query: "새 질문" },
					undefined,
					new AbortController().signal,
				),
			),
		).rejects.toThrow("router down");
		errorSpy.mockRestore();
	});

	it("still emits thread_id before any fulfillment event", async () => {
		const h = makeNewThreadHarness();
		const events: Array<{ event: string }> = [];
		const collect = (async () => {
			for await (const event of h.service.handleQuery(
				{ type: ThreadType.CHAT, userId: "u1" },
				{ query: "새 질문" },
			)) {
				events.push(event);
			}
		})();
		await new Promise((r) => setImmediate(r));
		for (const open of h.fetchGates) open();
		await new Promise((r) => setImmediate(r));
		for (const open of h.fetchGates) open();
		await collect;
		expect(events.map((e) => e.event)).toEqual(["thread_id", "text_chunk"]);
	});
});

describe("QueryService.generateTitle errors", () => {
	function makeService(fetch: jest.Mock) {
		const modelModule = {
			getModel: () => ({ fetch, generateMessages: (p: unknown) => [p] }),
			getModelOptions: () => ({}),
		} as unknown as ModelModule;
		const memoryModule = {
			getAgentMemory: () => undefined,
		} as unknown as MemoryModule;
		return new QueryService(
			modelModule,
			memoryModule,
			{} as unknown as IntentTriggerService,
			{} as unknown as IntentFulfillService,
		);
	}

	let errorSpy: jest.SpyInstance;
	beforeEach(() => {
		errorSpy = jest
			.spyOn(loggers.intent, "error")
			.mockImplementation(() => loggers.intent);
	});
	afterEach(() => errorSpy.mockRestore());

	it("does not log an error when the title call fails because of the abort", async () => {
		const controller = new AbortController();
		const service = makeService(
			jest.fn(async () => {
				controller.abort();
				throw new Error("Request was aborted.");
			}),
		);
		await expect(
			service.generateTitle("새 질문", undefined, controller.signal),
		).resolves.toBe("New Chat");
		expect(errorSpy).not.toHaveBeenCalled();
	});

	it("still logs a title error when not aborted", async () => {
		const service = makeService(
			jest.fn(async () => {
				throw new Error("model down");
			}),
		);
		await expect(
			service.generateTitle("새 질문", undefined, new AbortController().signal),
		).resolves.toBe("New Chat");
		expect(errorSpy).toHaveBeenCalledWith(
			"Error generating title",
			expect.anything(),
		);
	});
});

import type { MemoryModule, ModelModule } from "@/modules";
import { QueryService } from "@/services/query.service";
import { IntentFulfillService } from "@/services/intents/fulfill.service";
import type { IntentTriggerService } from "@/services/intents/trigger.service";
import type { ToolCallingService } from "@/services/tool-calling.service";
import { MessageRole, type ThreadObject, ThreadType } from "@/types/memory";
import type { ContextMessage, TurnContext } from "@/types/model-context";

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
			needsAggregation: false,
		})),
	} as unknown as IntentTriggerService;

	let messagesSnapshotAtTrigger: number | undefined;
	(intentTriggerService.intentTriggering as jest.Mock).mockImplementation(
		async () => {
			messagesSnapshotAtTrigger = thread.messages.length;
			return {
				intents: [{ subquery: "재작성된 짧은 질문" }],
				needsAggregation: false,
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
				_needsAggregation,
				turn: TurnContext,
			) => {
				threadMessagesAtFulfill = fulfillThread.messages.map(
					(m) => m.content.parts[0] as string,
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
				needsAggregation: false,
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

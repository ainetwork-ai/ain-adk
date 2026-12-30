import { setManifest } from "@/config/manifest";
import type { MemoryModule, ModelModule } from "@/modules";
import { IntentFulfillService } from "@/services/intents/fulfill.service";
import type { IntentTriggerService } from "@/services/intents/trigger.service";
import { PIIService } from "@/services/pii.service";
import { QueryService } from "@/services/query.service";
import type { ToolCallingService } from "@/services/tool-calling.service";
import {
	MessageRole,
	type MessageObject,
	type ThreadObject,
	ThreadType,
} from "@/types/memory";
import type { StreamEvent } from "@/types/stream";

const PHONE = "010-1234-5678";
const MASKED = "***-****-****";
const mask = (text: string) => text.replaceAll(PHONE, MASKED);

/** Real PIIService over a fake model: masks/detects the phone number. */
function piiService(): PIIService {
	const model = {
		generateMessages: ({ query }: { query: string }) => [query],
		fetch: async ([text]: string[]) => ({ content: mask(text) }),
	};
	const detector = {
		generateMessages: ({ query }: { query: string }) => [query],
		fetch: async ([text]: string[]) => ({ content: String(text.includes(PHONE)) }),
	};
	const modelModule = {
		getModel: (name?: string) => (name === "pii-model" ? detector : model),
		getModelOptions: () => ({}),
	} as unknown as ModelModule;
	const memoryModule = {
		getAgentMemory: () => undefined,
	} as unknown as MemoryModule;
	return new PIIService(modelModule, memoryModule);
}

const newThread = (): ThreadObject => ({
	type: ThreadType.CHAT,
	userId: "u1",
	threadId: "t1",
	title: "채팅",
	messages: [],
});

const stored = (addMessagesToThread: jest.Mock): MessageObject[] =>
	addMessagesToThread.mock.calls.flatMap(
		(call) => (call as unknown as [string, string, MessageObject[]])[2],
	);

function buildFulfill(loop: () => AsyncGenerator<StreamEvent, unknown>) {
	const addMessagesToThread = jest.fn(async () => undefined);
	const memoryModule = {
		getAgentMemory: () => undefined,
		getThreadMemory: () => ({ addMessagesToThread }),
	} as unknown as MemoryModule;
	const toolCallingService = {
		getTools: jest.fn(async () => []),
		run: jest.fn(loop),
	} as unknown as ToolCallingService;
	const service = new IntentFulfillService(
		{
			getModel: () => ({ generateMessages: (p: unknown) => [p] }),
		} as unknown as ModelModule,
		memoryModule,
		toolCallingService,
		undefined,
		piiService(),
	);
	return { service, addMessagesToThread };
}

function buildQuery() {
	const thread = newThread();
	const addMessagesToThread = jest.fn(async () => undefined);
	const createThread = jest.fn();
	const memoryModule = {
		getThreadMemory: () => ({
			getThread: jest.fn(async () => thread),
			createThread,
			addMessagesToThread,
		}),
	} as unknown as MemoryModule;
	const intentTriggering = jest.fn(async (query: string) => ({
		intents: [{ subquery: query }],
	}));
	const intentFulfill = jest.fn(async function* () {});
	const service = new QueryService(
		{} as unknown as ModelModule,
		memoryModule,
		{ intentTriggering } as unknown as IntentTriggerService,
		{ intentFulfill } as unknown as IntentFulfillService,
		piiService(),
	);
	return {
		service,
		addMessagesToThread,
		createThread,
		intentTriggering,
		intentFulfill,
	};
}

async function collect(gen: AsyncGenerator<StreamEvent>) {
	const events: StreamEvent[] = [];
	for await (const event of gen) events.push(event);
	return events;
}

const text = (delta: string): StreamEvent => ({
	event: "text_chunk",
	data: { delta },
});

beforeAll(() => setManifest({ name: "TestAgent", description: "test" }));

let savedMode: string | undefined;
beforeEach(() => {
	savedMode = process.env.PII_FILTER_MODE;
});
afterEach(() => {
	if (savedMode === undefined) delete process.env.PII_FILTER_MODE;
	else process.env.PII_FILTER_MODE = savedMode;
});

describe("PII MASK on the save path", () => {
	beforeEach(() => {
		process.env.PII_FILTER_MODE = "mask";
	});

	it("stores the model answer masked", async () => {
		const ctx = buildFulfill(async function* () {
			yield text(`연락처는 ${PHONE} 입니다`);
			return { toolCallsExecuted: 0 };
		});
		await collect(
			ctx.service.intentFulfill([{ subquery: "q" }], newThread(), "q", {
				priorResults: [],
			}),
		);
		const [message] = stored(ctx.addMessagesToThread);
		expect(message.role).toBe(MessageRole.MODEL);
		expect(message.parts[0].text).toBe(`연락처는 ${MASKED} 입니다`);
	});

	it("stores an interrupted answer masked", async () => {
		const controller = new AbortController();
		const ctx = buildFulfill(async function* () {
			yield text(`부분 ${PHONE}`);
			controller.abort();
			return { toolCallsExecuted: 0 };
		});
		await collect(
			ctx.service.intentFulfill(
				[{ subquery: "q" }],
				newThread(),
				"q",
				{ priorResults: [] },
				controller.signal,
			),
		);
		const [message] = stored(ctx.addMessagesToThread);
		expect(message.parts[0].text).toBe(`부분 ${MASKED}`);
		expect(message.metadata?.interrupted).toBe(true);
	});

	it("masks thinking data before it is stored", async () => {
		const { service } = buildQuery();
		const data = await service.filterThinkingDataForStorage({
			title: `조회 ${PHONE}`,
			description: `고객 ${PHONE} 확인`,
		});
		expect(data.title).toBe(`조회 ${MASKED}`);
		expect(data.description).toBe(`고객 ${MASKED} 확인`);
	});

	it("routes, stores and answers the masked query", async () => {
		const ctx = buildQuery();
		await collect(
			ctx.service.handleQuery(
				{ type: ThreadType.CHAT, userId: "u1", threadId: "t1" },
				{ query: `내 번호 ${PHONE}` },
			),
		);
		const masked = `내 번호 ${MASKED}`;
		expect(ctx.intentTriggering.mock.calls[0][0]).toBe(masked);
		expect(ctx.intentFulfill.mock.calls[0][2]).toBe(masked);
		const [message] = stored(ctx.addMessagesToThread);
		expect(message.role).toBe(MessageRole.USER);
		expect(message.parts[0].text).toBe(masked);
	});
});

describe("PII REJECT", () => {
	beforeEach(() => {
		process.env.PII_FILTER_MODE = "reject";
	});

	it("a query with PII gets the rejection text and stores nothing", async () => {
		const ctx = buildQuery();
		const events = await collect(
			ctx.service.handleQuery(
				{ type: ThreadType.CHAT, userId: "u1", threadId: "t1" },
				{ query: `내 번호 ${PHONE}` },
			),
		);
		expect(events.filter((e) => e.event === "text_chunk")).toEqual([
			text("개인정보 내역은 처리할 수 없습니다."),
		]);
		expect(ctx.intentTriggering).not.toHaveBeenCalled();
		expect(ctx.intentFulfill).not.toHaveBeenCalled();
		expect(ctx.createThread).not.toHaveBeenCalled();
		expect(ctx.addMessagesToThread).not.toHaveBeenCalled();
	});

	it("a query without PII proceeds unchanged", async () => {
		const ctx = buildQuery();
		await collect(
			ctx.service.handleQuery(
				{ type: ThreadType.CHAT, userId: "u1", threadId: "t1" },
				{ query: "오늘 매출" },
			),
		);
		expect(ctx.intentTriggering.mock.calls[0][0]).toBe("오늘 매출");
		expect(stored(ctx.addMessagesToThread)[0].parts[0].text).toBe(
			"오늘 매출",
		);
	});
});

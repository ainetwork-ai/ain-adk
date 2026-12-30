/**
 * End to end: a real AINAgent (express app, container, services) over real
 * HTTP, with a scripted model, an in-memory memory and MCP/A2A modules stubbed
 * at their method level.
 */
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { container } from "@/container";
import { AINAgent } from "@/index";
import {
	A2AModule,
	type AuthModule,
	BaseModel,
	type IMemory,
	MCPModule,
	MemoryModule,
	type ModelFetchOptions,
	ModelModule,
} from "@/modules";
import { CONNECTOR_PROTOCOL_TYPE, type ConnectorTool } from "@/types/connector";
import {
	type Intent,
	type MessageObject,
	MessageRole,
	type ThreadMetadata,
	type ThreadObject,
	ThreadType,
} from "@/types/memory";
import type { CanonicalMessageObject } from "@/types/memory";
import type { ContextMessage } from "@/types/model-context";
import type { LLMStream, StreamChunk } from "@/types/stream";
import { loggers } from "@/utils/logger";

// ---------- scripted model ----------

type ModelMessage = { role: string; text: string };
type StreamStep = StreamChunk[] | ((signal?: AbortSignal) => LLMStream);

const text = (content: string): StreamChunk => ({ delta: { content } });
const toolCall = (id: string, name: string, args: object): StreamChunk => ({
	delta: {
		tool_calls: [
			{
				index: 0,
				id,
				type: "function",
				function: { name, arguments: JSON.stringify(args) },
			},
		],
	},
});
const routed = (...names: string[]) =>
	JSON.stringify({
		intents: names.map((intentName) => ({
			intentName,
			actionPlan: `${intentName} 계획`,
		})),
		actionPlan: "",
	});

class ScriptedModel extends BaseModel<ModelMessage, string> {
	/** Router answers, one per routing call. */
	routes: string[] = [];
	/** Tool-loop model answers, one per streaming call. */
	streams: StreamStep[] = [];
	/** A copy of the messages each streaming call received. */
	streamInputs: ModelMessage[][] = [];

	generateMessages(params: {
		query: string;
		history?: ContextMessage[];
		systemPrompt?: string;
	}): ModelMessage[] {
		return [
			...(params.systemPrompt
				? [{ role: "system", text: params.systemPrompt }]
				: []),
			...(params.history ?? []).map((h) => ({ role: h.role, text: h.text })),
			{ role: MessageRole.USER, text: params.query },
		];
	}
	appendAssistantToolCallTurn(
		messages: ModelMessage[],
		turn: { content: string | null; toolCalls: unknown[] },
	): void {
		messages.push({ role: "assistant", text: JSON.stringify(turn.toolCalls) });
	}
	appendToolResult(
		messages: ModelMessage[],
		result: { content: string },
	): void {
		messages.push({ role: "tool", text: result.content });
	}
	convertToolsToFunctions(tools: ConnectorTool[]): string[] {
		return tools.map((t) => t.toolName);
	}
	async fetch(_messages: ModelMessage[], options?: ModelFetchOptions) {
		if (!options?.responseSchema) return { content: "새 대화" }; // title
		const route = this.routes.shift();
		if (route === undefined) throw new Error("unexpected routing call");
		return { content: route };
	}
	async fetchWithContextMessage(): Promise<never> {
		throw new Error("not used");
	}
	async fetchStreamWithContextMessage(
		messages: ModelMessage[],
		_functions: string[],
		options?: ModelFetchOptions,
	): Promise<LLMStream> {
		this.streamInputs.push(messages.map((m) => ({ ...m })));
		const step = this.streams.shift();
		if (!step) throw new Error("unexpected model call");
		if (typeof step === "function") return step(options?.signal);
		return (async function* () {
			yield* step;
		})();
	}
}

// ---------- in-memory memory ----------

function intent(name: string): Intent {
	return {
		id: `id-${name}`,
		name,
		description: `${name} 질문`,
		status: "active",
		prompt: `PROMPT-${name}`,
	};
}

class InMemory implements IMemory {
	threads = new Map<string, { meta: ThreadMetadata; messages: MessageObject[] }>();
	constructor(private intents: Intent[]) {}

	async connect() {}
	async disconnect() {}
	isConnected() {
		return true;
	}
	getThreadMemory() {
		const threads = this.threads;
		return {
			async getThread(
				userId: string,
				threadId: string,
			): Promise<ThreadObject | undefined> {
				const t = threads.get(threadId);
				if (!t || t.meta.userId !== userId) return undefined;
				return { ...t.meta, messages: [...t.messages] }; // a copy, like a DB
			},
			async createThread(
				type: ThreadType,
				userId: string,
				threadId: string,
				title: string,
			): Promise<ThreadObject> {
				const meta = { type, userId, threadId, title };
				threads.set(threadId, { meta, messages: [] });
				return { ...meta, messages: [] };
			},
			async addMessagesToThread(
				_userId: string,
				threadId: string,
				messages: MessageObject[],
			) {
				threads.get(threadId)?.messages.push(...messages);
			},
			async deleteThread() {},
			async listThreads() {
				return [];
			},
			async updateThreadPin() {},
		};
	}
	getIntentMemory() {
		const intents = this.intents;
		return {
			async getIntent(id: string) {
				return intents.find((i) => i.id === id);
			},
			async getIntentByName(name: string) {
				return intents.find((i) => i.name === name);
			},
			async listIntents() {
				return intents;
			},
			async saveIntent() {},
			async updateIntent() {},
			async deleteIntent() {},
		};
	}
	getAgentMemory() {
		return { getAgentPrompt: async () => "" };
	}
	getWorkflowTemplateMemory(): never {
		return undefined as never;
	}
	getUserWorkflowMemory(): never {
		return undefined as never;
	}
}

// ---------- harness ----------

const USER_ID = "u1";
const MCP_TOOL: ConnectorTool = {
	toolName: "db-query",
	connectorName: "db",
	protocol: CONNECTOR_PROTOCOL_TYPE.MCP,
	description: "DB 조회",
	inputSchema: { type: "object" },
};
const A2A_TOOL: ConnectorTool = {
	toolName: "room-agent",
	connectorName: "room-agent",
	protocol: CONNECTOR_PROTOCOL_TYPE.A2A,
	description: "객실 분석 에이전트",
	inputSchema: { type: "object" },
};

type SSEEvent = { event: string; data: Record<string, unknown> };

let server: Server | undefined;

async function startAgent(options: {
	intents?: Intent[];
	intentMode?: "single" | "multi";
}) {
	container.reset(); // services are singletons; rebuild them for this agent
	const model = new ScriptedModel();
	const modelModule = new ModelModule();
	modelModule.addModel("scripted", model);
	const memory = new InMemory(options.intents ?? []);
	const mcpModule = new MCPModule();
	const mcpUseTool = jest
		.spyOn(mcpModule, "useTool")
		.mockImplementation(async function* () {
			return "매출 100";
		});
	jest.spyOn(mcpModule, "getTools").mockReturnValue([MCP_TOOL]);
	const a2aModule = new A2AModule();
	jest.spyOn(a2aModule, "getTools").mockResolvedValue([A2A_TOOL]);
	const a2aUseTool = jest
		.spyOn(a2aModule, "useTool")
		.mockImplementation(async function* () {
			return "점유율 80%";
		});
	const authModule = {
		authenticate: async () => ({ isAuthenticated: true, userId: USER_ID }),
	} as unknown as AuthModule;

	const agent = new AINAgent(
		{ name: "TestAgent", description: "e2e" },
		{
			authModule,
			modelModule,
			memoryModule: new MemoryModule(memory),
			mcpModule,
			a2aModule,
		},
		{ intentMode: options.intentMode },
	);
	const listening = agent.app.listen(0);
	server = listening;
	await new Promise<void>((resolve) => listening.once("listening", resolve));
	const { port } = listening.address() as AddressInfo;
	return {
		model,
		memory,
		mcpUseTool,
		a2aUseTool,
		url: `http://127.0.0.1:${port}/query/stream`,
	};
}

// Every request logs at info level; keep the test output readable.
beforeAll(() => {
	for (const logger of Object.values(loggers)) logger.silent = true;
});
afterAll(() => {
	for (const logger of Object.values(loggers)) logger.silent = false;
});

afterEach(async () => {
	jest.restoreAllMocks();
	const s = server;
	server = undefined;
	if (s) {
		s.closeAllConnections();
		await new Promise((resolve) => s.close(resolve));
	}
});

/** POSTs a query and parses the SSE events; `stopWhen` disconnects early. */
async function query(
	url: string,
	body: Record<string, unknown>,
	stopWhen?: (events: SSEEvent[]) => boolean,
): Promise<SSEEvent[]> {
	const controller = new AbortController();
	const res = await fetch(url, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ type: ThreadType.CHAT, ...body }),
		signal: controller.signal,
	});
	expect(res.status).toBe(200);
	const reader = (res.body as ReadableStream<Uint8Array>).getReader();
	const decoder = new TextDecoder();
	const events: SSEEvent[] = [];
	let buffer = "";
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			buffer += decoder.decode(value, { stream: true });
			let end = buffer.indexOf("\n\n");
			while (end >= 0) {
				const block = buffer.slice(0, end);
				buffer = buffer.slice(end + 2);
				const event = /^event: (.*)$/m.exec(block)?.[1];
				const data = /^data: (.*)$/m.exec(block)?.[1];
				if (event && data) events.push({ event, data: JSON.parse(data) });
				end = buffer.indexOf("\n\n");
			}
			if (stopWhen?.(events)) {
				controller.abort();
				break;
			}
		}
	} catch (error) {
		if (!controller.signal.aborted) throw error;
	}
	return events;
}

// The canonical message and tool events ride alongside these; they have
// their own test below.
const CANONICAL_EVENTS = new Set([
	"message_start",
	"part_delta",
	"message_complete",
	"tool_start",
	"tool_output",
]);
const types = (events: SSEEvent[]) =>
	events.map((e) => e.event).filter((e) => !CANONICAL_EVENTS.has(e));
const answer = (events: SSEEvent[]) =>
	events
		.filter((e) => e.event === "text_chunk")
		.map((e) => e.data.delta)
		.join("");
const threadIdOf = (events: SSEEvent[]) =>
	events.find((e) => e.event === "thread_id")?.data.threadId as string;
const saved = (memory: InMemory, threadId: string) =>
	(memory.threads.get(threadId)?.messages ?? []).map((m) => ({
		role: m.role,
		text: (m as CanonicalMessageObject).parts
			.map((p) => (p.kind === "text" ? p.text : ""))
			.join(""),
		metadata: m.metadata,
	}));
const nonThinking = (memory: InMemory, threadId: string) =>
	saved(memory, threadId).filter((m) => m.metadata?.isThinking !== true);

async function waitFor(check: () => boolean, ms = 2000) {
	const until = Date.now() + ms;
	while (!check()) {
		if (Date.now() > until) throw new Error("timed out waiting");
		await new Promise((r) => setTimeout(r, 10));
	}
}

// ---------- flows ----------

describe("POST /query/stream end to end", () => {
	it("1. no intent matched → answer streamed, user and model messages saved", async () => {
		const h = await startAgent({ intents: [intent("sales")] });
		h.model.routes.push(routed());
		h.model.streams.push([text("안녕하세요, "), text("무엇을 도와드릴까요?")]);

		const events = await query(h.url, { message: "안녕" });

		expect(types(events)).toEqual(["thread_id", "text_chunk", "text_chunk"]);
		expect(events[0].data).toMatchObject({ userId: USER_ID, title: "새 대화" });
		expect(answer(events)).toBe("안녕하세요, 무엇을 도와드릴까요?");
		expect(h.model.streamInputs[0][0].text).not.toContain("<intent");
		expect(saved(h.memory, threadIdOf(events))).toEqual([
			{
				role: MessageRole.USER,
				text: "안녕",
				metadata: { intents: [] },
			},
			{
				role: MessageRole.MODEL,
				text: "안녕하세요, 무엇을 도와드릴까요?",
				metadata: undefined,
			},
		]);
	});

	it("2. one intent with one MCP tool call → thinking_process, tool executed, final text", async () => {
		const h = await startAgent({ intents: [intent("sales")] });
		h.model.routes.push(routed("sales"));
		h.model.streams.push(
			[
				toolCall("call_1", "db-query", {
					__adk_thinking_text: "어제 매출을 조회합니다",
					day: "yesterday",
				}),
			],
			[text("어제 매출은 100입니다.")],
		);

		const events = await query(h.url, { message: "어제 매출은?" });

		expect(types(events)).toEqual([
			"thread_id",
			"thinking_process", // the matched intent
			"thinking_process", // the tool call
			"text_chunk",
		]);
		expect(events[1].data).toEqual({
			title: "[TestAgent] sales",
			description: "sales 계획",
		});
		expect(events[2].data).toEqual({
			title: "[TestAgent] MCP 실행: db-query",
			description: "어제 매출을 조회합니다",
		});
		expect(h.mcpUseTool).toHaveBeenCalledWith(
			MCP_TOOL,
			{ day: "yesterday" },
			expect.objectContaining({ userId: USER_ID }),
		);
		// The tool result went back to the model before the final answer.
		expect(h.model.streamInputs[1].at(-1)).toEqual({
			role: "tool",
			text: "매출 100",
		});
		expect(answer(events)).toBe("어제 매출은 100입니다.");

		const threadId = threadIdOf(events);
		expect(nonThinking(h.memory, threadId)).toEqual([
			{
				role: MessageRole.USER,
				text: "어제 매출은?",
				metadata: { intents: [{ id: "id-sales" }] },
			},
			{
				role: MessageRole.MODEL,
				text: "어제 매출은 100입니다.",
				metadata: undefined,
			},
		]);
		const thinking = saved(h.memory, threadId).filter(
			(m) => m.metadata?.isThinking === true,
		);
		expect(thinking.map((m) => [m.role, m.text])).toEqual([
			[MessageRole.MODEL, "[TestAgent] sales"],
			[MessageRole.MODEL, "[TestAgent] MCP 실행: db-query"],
		]);
	});

	it("3. two intents in multi mode → one tool loop carrying both intent sections", async () => {
		const h = await startAgent({ intents: [intent("sales"), intent("reviews")] });
		h.model.routes.push(routed("sales", "reviews"));
		h.model.streams.push([text("매출과 리뷰 요약입니다.")]);

		const events = await query(h.url, { message: "매출과 리뷰를 알려줘" });

		expect(types(events)).toEqual([
			"thread_id",
			"thinking_process",
			"thinking_process",
			"text_chunk",
		]);
		expect(h.model.streamInputs).toHaveLength(1);
		const systemPrompt = h.model.streamInputs[0][0].text;
		expect(systemPrompt).toContain('<intent name="sales">\nPROMPT-sales');
		expect(systemPrompt).toContain('<intent name="reviews">\nPROMPT-reviews');
		const [user] = nonThinking(h.memory, threadIdOf(events));
		expect(user.metadata?.intents).toEqual([
			{ id: "id-sales" },
			{ id: "id-reviews" },
		]);
	});

	it("4. A2A tool call → the sub-agent receives the model-written request", async () => {
		const h = await startAgent({});
		h.model.streams.push(
			[toolCall("call_1", "room-agent", { request: "지난주 객실 점유율을 알려줘" })],
			[text("지난주 점유율은 80%입니다.")],
		);

		const events = await query(h.url, { message: "객실 어땠어?" });

		expect(types(events)).toEqual(["thread_id", "thinking_process", "text_chunk"]);
		expect(events[1].data.title).toBe("[TestAgent] A2A 실행: room-agent");
		expect(h.a2aUseTool).toHaveBeenCalledTimes(1);
		expect(h.a2aUseTool).toHaveBeenCalledWith(
			A2A_TOOL,
			"지난주 객실 점유율을 알려줘",
			threadIdOf(events),
			[], // no attachments on this turn
		);
		expect(answer(events)).toBe("지난주 점유율은 80%입니다.");
		// The sub-agent's answer is a tool result: not stored on the thread.
		expect(saved(h.memory, threadIdOf(events))).toEqual([
			{ role: MessageRole.USER, text: "객실 어땠어?", metadata: { intents: [] } },
			{
				role: MessageRole.MODEL,
				text: "[TestAgent] A2A 실행: room-agent",
				metadata: {
					isThinking: true,
					thinkData: {
						title: "[TestAgent] A2A 실행: room-agent",
						description: "",
					},
				},
			},
			{
				role: MessageRole.MODEL,
				text: "지난주 점유율은 80%입니다.",
				metadata: undefined,
			},
		]);
	});

	it("5. a follow-up on the same thread sees the first turn, without thinking messages", async () => {
		const h = await startAgent({ intents: [intent("sales")] });
		h.model.routes.push(routed("sales"), routed("sales"), routed("sales"));
		h.model.streams.push(
			[toolCall("call_1", "db-query", { day: "yesterday" })],
			[text("어제 매출은 100입니다.")],
			[text("그제보다 10 늘었습니다.")],
			[text("지난주보다 5 늘었습니다.")],
		);

		const first = await query(h.url, { message: "어제 매출은?" });
		const threadId = threadIdOf(first);
		expect(saved(h.memory, threadId).some((m) => m.metadata?.isThinking)).toBe(
			true,
		);

		const second = await query(h.url, { message: "그제와 비교하면?", threadId });

		expect(types(second)).toEqual(["thinking_process", "text_chunk"]);
		const input = h.model.streamInputs[2];
		expect(input.slice(1)).toEqual([
			{ role: MessageRole.USER, text: "어제 매출은?" },
			{ role: MessageRole.MODEL, text: "어제 매출은 100입니다." },
			{ role: MessageRole.USER, text: "그제와 비교하면?" },
		]);
		expect(JSON.stringify(input)).not.toContain("MCP 실행");
		expect(nonThinking(h.memory, threadId).map((m) => m.text)).toEqual([
			"어제 매출은?",
			"어제 매출은 100입니다.",
			"그제와 비교하면?",
			"그제보다 10 늘었습니다.",
		]);
		// The follow-up turn's thinking is stored too (no thread_id event there).
		const thinkingTexts = () =>
			saved(h.memory, threadId)
				.filter((m) => m.metadata?.isThinking === true)
				.map((m) => [m.role, m.text]);
		expect(thinkingTexts()).toEqual([
			[MessageRole.MODEL, "[TestAgent] sales"],
			[MessageRole.MODEL, "[TestAgent] MCP 실행: db-query"],
			[MessageRole.MODEL, "[TestAgent] sales"],
		]);

		// A third turn's model input still carries no stored thinking message.
		await query(h.url, { message: "지난주와 비교하면?", threadId });
		const third = h.model.streamInputs[3];
		expect(third.slice(1)).toEqual([
			{ role: MessageRole.USER, text: "어제 매출은?" },
			{ role: MessageRole.MODEL, text: "어제 매출은 100입니다." },
			{ role: MessageRole.USER, text: "그제와 비교하면?" },
			{ role: MessageRole.MODEL, text: "그제보다 10 늘었습니다." },
			{ role: MessageRole.USER, text: "지난주와 비교하면?" },
		]);
		expect(JSON.stringify(third)).not.toContain("[TestAgent] sales");
		expect(thinkingTexts()).toHaveLength(4);
	});

	it("6. single mode with a router answer naming two intents → only the first is used", async () => {
		const h = await startAgent({
			intents: [intent("sales"), intent("reviews")],
			intentMode: "single",
		});
		h.model.routes.push(routed("sales", "reviews"));
		h.model.streams.push([text("매출 답변")]);

		const events = await query(h.url, { message: "매출과 리뷰를 알려줘" });

		expect(types(events)).toEqual(["thread_id", "thinking_process", "text_chunk"]);
		const systemPrompt = h.model.streamInputs[0][0].text;
		expect(systemPrompt).toContain('<intent name="sales">');
		expect(systemPrompt).not.toContain('<intent name="reviews">');
		const [user] = nonThinking(h.memory, threadIdOf(events));
		expect(user.metadata?.intents).toEqual([
			{ id: "id-sales" },
		]);
	});

	it("7. client disconnects mid-answer → the partial answer is saved with interrupted: true", async () => {
		const h = await startAgent({});
		let modelSawAbort = false;
		h.model.streams.push((signal) =>
			(async function* () {
				yield text("부분 답변");
				// Like a provider: hang until the request is aborted, then reject.
				await new Promise<void>((resolve) => {
					if (signal?.aborted) resolve();
					signal?.addEventListener("abort", () => resolve());
				});
				modelSawAbort = true;
				throw new Error("Request was aborted.");
			})(),
		);

		const events = await query(h.url, { message: "길게 설명해줘" }, (seen) =>
			seen.some((e) => e.event === "text_chunk"),
		);
		const threadId = threadIdOf(events);
		await waitFor(() => nonThinking(h.memory, threadId).length === 2);

		expect(types(events)).toEqual(["thread_id", "text_chunk"]);
		expect(events.find((e) => e.event === "text_chunk")?.data).toEqual({
			delta: "부분 답변",
		});
		expect(modelSawAbort).toBe(true);
		expect(nonThinking(h.memory, threadId)[1]).toEqual({
			role: MessageRole.MODEL,
			text: "부분 답변",
			metadata: { interrupted: true },
		});
	});
});

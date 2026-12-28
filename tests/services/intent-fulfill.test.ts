import { setManifest } from "@/config/manifest";
import type { MemoryModule, ModelModule } from "@/modules";
import { IntentFulfillService } from "@/services/intents/fulfill.service";
import type { ToolCallingService } from "@/services/tool-calling.service";
import type { WorkflowExecutionService } from "@/services/workflow-execution.service";
import type { OnIntentFallback, OnIntentFulfill } from "@/types/agent";
import {
	type Intent,
	MessageRole,
	type ThreadObject,
	ThreadType,
	type TriggeredIntent,
} from "@/types/memory";
import type { ContextMessage } from "@/types/model-context";
import type { StreamEvent } from "@/types/stream";

const QUERY = "매출과 리뷰를 알려줘";

function intent(name: string, extra: Partial<Intent> = {}): Intent {
	return {
		id: `id-${name}`,
		name,
		description: name,
		status: "active",
		prompt: `PROMPT-${name}`,
		...extra,
	};
}

function text(delta: string): StreamEvent {
	return { event: "text_chunk", data: { delta } };
}

const DOC_EVENT: StreamEvent = {
	event: "document_id",
	data: { documentId: "doc-1", slotId: "slot-1" },
};

type RunParams = {
	messages: Array<{
		systemPrompt: string;
		history: ContextMessage[];
		query: string;
	}>;
	toolChoice?: string;
	signal?: AbortSignal;
};

function build(options?: {
	onIntentFallback?: OnIntentFallback;
	onIntentFulfill?: OnIntentFulfill;
	workflow?: () => AsyncGenerator<StreamEvent>;
	loop?: () => AsyncGenerator<StreamEvent, { toolCallsExecuted: number }>;
}) {
	const runs: RunParams[] = [];
	const modelModule = {
		getModel: () => ({
			generateMessages: (params: unknown) => [params],
		}),
	} as unknown as ModelModule;
	const addMessagesToThread = jest.fn(async () => undefined);
	const memoryModule = {
		getAgentMemory: () => undefined,
		getThreadMemory: () => ({ addMessagesToThread }),
	} as unknown as MemoryModule;
	const toolCallingService = {
		getTools: jest.fn(async () => []),
		run: jest.fn(async function* (params: RunParams) {
			runs.push(params);
			if (options?.loop) return yield* options.loop();
			yield text("루프 응답");
			return { toolCallsExecuted: 0 };
		}),
	} as unknown as ToolCallingService;
	const executeIntentWorkflowStream = jest.fn(
		options?.workflow ?? (async function* () {}),
	);
	const workflowExecutionService = options?.workflow
		? ({ executeIntentWorkflowStream } as unknown as WorkflowExecutionService)
		: undefined;
	const service = new IntentFulfillService(
		modelModule,
		memoryModule,
		toolCallingService,
		options?.onIntentFallback,
		undefined,
		workflowExecutionService,
		options?.onIntentFulfill,
	);
	const thread: ThreadObject = {
		type: ThreadType.CHAT,
		userId: "u1",
		threadId: "t1",
		title: "채팅",
		messages: [],
	};
	return {
		service,
		runs,
		addMessagesToThread,
		executeIntentWorkflowStream,
		thread,
	};
}

async function fulfill(
	ctx: ReturnType<typeof build>,
	intents: TriggeredIntent[],
	signal?: AbortSignal,
) {
	const events: StreamEvent[] = [];
	for await (const event of ctx.service.intentFulfill(
		intents,
		ctx.thread,
		QUERY,
		{ priorResults: [] },
		signal,
	)) {
		events.push(event);
	}
	return events;
}

function savedTexts(ctx: ReturnType<typeof build>) {
	return ctx.addMessagesToThread.mock.calls.map((call) => {
		const [, , messages] = call as unknown as [
			string,
			string,
			Array<{ role: MessageRole; content: { parts: string[] } }>,
		];
		return { role: messages[0].role, text: messages[0].content.parts[0] };
	});
}

function savedMetadata(ctx: ReturnType<typeof build>) {
	return ctx.addMessagesToThread.mock.calls.map((call) => {
		const [, , messages] = call as unknown as [
			string,
			string,
			Array<{ metadata?: Record<string, unknown> }>,
		];
		return messages[0].metadata;
	});
}

async function* workflowOf(...events: StreamEvent[]) {
	for (const e of events) yield e;
}

async function* failingWorkflow(): AsyncGenerator<StreamEvent> {
	throw new Error("User workflow or template not found: wf-1");
}

beforeAll(() => {
	setManifest({ name: "TestAgent", description: "test" });
});

describe("IntentFulfillService.intentFulfill", () => {
	it("no intent, no fallback → one loop without intent prompt", async () => {
		const ctx = build();
		await fulfill(ctx, [{ subquery: QUERY }]);
		expect(ctx.runs).toHaveLength(1);
		expect(ctx.runs[0].messages[0].systemPrompt).not.toContain("<intent");
		expect(ctx.runs[0].messages[0].systemPrompt).not.toContain(
			"<earlier_results>",
		);
		expect(ctx.runs[0].messages[0].query).toBe(QUERY);
	});

	it("no intent with fallback → fallback stream is the response", async () => {
		const ctx = build({
			onIntentFallback: () => workflowOf(text("폴백 응답")),
		});
		await fulfill(ctx, [{ subquery: QUERY }]);
		expect(ctx.runs).toHaveLength(0);
		expect(savedTexts(ctx)).toEqual([
			{ role: MessageRole.MODEL, text: "폴백 응답" },
		]);
	});

	it("single prompt intent → one loop streaming directly", async () => {
		const ctx = build();
		const events = await fulfill(ctx, [
			{ subquery: QUERY, intent: intent("sales") },
		]);
		expect(events).toContainEqual(text("루프 응답"));
		expect(ctx.runs).toHaveLength(1);
	});

	it("two prompt intents → ONE loop with both prompts", async () => {
		const ctx = build();
		await fulfill(ctx, [
			{ subquery: QUERY, intent: intent("sales") },
			{ subquery: QUERY, intent: intent("reviews") },
		]);
		expect(ctx.runs).toHaveLength(1);
		const { systemPrompt } = ctx.runs[0].messages[0];
		expect(systemPrompt).toContain("PROMPT-sales");
		expect(systemPrompt).toContain("PROMPT-reviews");
		expect(systemPrompt).toContain("sales");
		expect(systemPrompt).toContain("reviews");
	});

	it("required toolChoice on any matched intent → required", async () => {
		const ctx = build();
		await fulfill(ctx, [
			{ subquery: QUERY, intent: intent("sales") },
			{ subquery: QUERY, intent: intent("reviews", { toolChoice: "required" }) },
		]);
		expect(ctx.runs[0].toolChoice).toBe("required");
	});

	it("single workflow intent → workflow stream is the response", async () => {
		const ctx = build({
			workflow: () => workflowOf(DOC_EVENT, text("워크플로 응답")),
		});
		const events = await fulfill(ctx, [
			{ subquery: QUERY, intent: intent("report", { workflowId: "wf-1" }) },
		]);
		expect(ctx.runs).toHaveLength(0);
		expect(events).toContainEqual(DOC_EVENT);
		expect(ctx.executeIntentWorkflowStream).toHaveBeenCalledWith(
			"wf-1",
			ctx.thread,
			QUERY,
			undefined,
		);
	});

	it("single workflow intent failing before first event → loop fallback", async () => {
		const ctx = build({ workflow: failingWorkflow });
		await fulfill(ctx, [
			{ subquery: QUERY, intent: intent("report", { workflowId: "wf-1" }) },
		]);
		expect(ctx.runs).toHaveLength(1);
		expect(ctx.runs[0].messages[0].systemPrompt).toContain("PROMPT-report");
	});

	it("workflow + prompt intent → workflow output becomes a prior result, non-text events pass through", async () => {
		const ctx = build({
			workflow: () => workflowOf(DOC_EVENT, text("워크플로 응답")),
		});
		const events = await fulfill(ctx, [
			{ subquery: QUERY, intent: intent("report", { workflowId: "wf-1" }) },
			{ subquery: QUERY, intent: intent("sales") },
		]);
		expect(events).toContainEqual(DOC_EVENT);
		expect(events).not.toContainEqual(text("워크플로 응답"));
		expect(ctx.runs).toHaveLength(1);
		const { history, systemPrompt } = ctx.runs[0].messages[0];
		expect(history.at(-1)).toEqual({
			role: MessageRole.MODEL,
			text: "워크플로 응답",
		});
		expect(systemPrompt).toContain("PROMPT-sales");
		expect(systemPrompt).not.toContain("PROMPT-report");
		// The user never saw the executor's text, so the model is told to carry it.
		expect(systemPrompt).toContain("<earlier_results>");
	});

	it("workflow + prompt intent, workflow fails before first event → still answers", async () => {
		const ctx = build({ workflow: failingWorkflow });
		await fulfill(ctx, [
			{ subquery: QUERY, intent: intent("report", { workflowId: "wf-1" }) },
			{ subquery: QUERY, intent: intent("sales") },
		]);
		expect(ctx.runs).toHaveLength(1);
		expect(ctx.runs[0].messages[0].systemPrompt).toContain("PROMPT-report");
		expect(savedTexts(ctx)).toEqual([
			{ role: MessageRole.MODEL, text: "루프 응답" },
		]);
	});

	it("emits one thinking_process per matched intent before running", async () => {
		const ctx = build();
		const events = await fulfill(ctx, [
			{ subquery: QUERY, intent: intent("sales"), actionPlan: "매출 조회" },
			{ subquery: QUERY, intent: intent("reviews"), actionPlan: "리뷰 조회" },
		]);
		const firstText = events.findIndex((e) => e.event === "text_chunk");
		const thinking = events
			.slice(0, firstText)
			.filter((e) => e.event === "thinking_process");
		expect(thinking).toHaveLength(2);
	});

	it("saves exactly one MODEL message with the streamed text", async () => {
		const ctx = build();
		await fulfill(ctx, [
			{ subquery: QUERY, intent: intent("sales") },
			{ subquery: QUERY, intent: intent("reviews") },
		]);
		expect(ctx.addMessagesToThread).toHaveBeenCalledTimes(1);
		expect(savedTexts(ctx)).toEqual([
			{ role: MessageRole.MODEL, text: "루프 응답" },
		]);
	});

	it("runs the loop with the original query even when subqueries differ", async () => {
		const ctx = build();
		await fulfill(ctx, [
			{ subquery: "매출만", intent: intent("sales") },
			{ subquery: "리뷰만", intent: intent("reviews") },
		]);
		expect(ctx.runs[0].messages[0].query).toBe(QUERY);
	});

	it("two executors, no prompt intent → one loop without intent section and two prior results", async () => {
		const ctx = build({
			onIntentFulfill: ({ triggeredIntent }) =>
				workflowOf(text(`결과-${triggeredIntent.intent?.name}`)),
		});
		await fulfill(ctx, [
			{ subquery: QUERY, intent: intent("a") },
			{ subquery: QUERY, intent: intent("b") },
		]);
		expect(ctx.runs).toHaveLength(1);
		const { history, systemPrompt } = ctx.runs[0].messages[0];
		expect(systemPrompt).not.toContain("<intent");
		expect(history).toEqual([
			{ role: MessageRole.MODEL, text: "결과-a" },
			{ role: MessageRole.MODEL, text: "결과-b" },
		]);
	});

	it("an executor with no text adds no prior result", async () => {
		const ctx = build({
			onIntentFulfill: ({ triggeredIntent }) =>
				triggeredIntent.intent?.name === "doc" ? workflowOf(DOC_EVENT) : undefined,
		});
		const events = await fulfill(ctx, [
			{ subquery: QUERY, intent: intent("doc") },
			{ subquery: QUERY, intent: intent("sales") },
		]);
		expect(events).toContainEqual(DOC_EVENT);
		expect(ctx.runs[0].messages[0].history).toEqual([]);
	});

	it("an executor failing after it streamed rethrows, keeping the other executor's events", async () => {
		const OTHER_EVENT: StreamEvent = {
			event: "document_id",
			data: { documentId: "doc-2", slotId: "slot-2" },
		};
		async function* failingAfterYield(): AsyncGenerator<StreamEvent> {
			yield DOC_EVENT;
			throw new Error("mid-stream failure");
		}
		const ctx = build({
			onIntentFulfill: ({ triggeredIntent }) =>
				triggeredIntent.intent?.name === "bad"
					? failingAfterYield()
					: workflowOf(OTHER_EVENT, text("좋은 결과")),
		});
		const events: StreamEvent[] = [];
		await expect(
			(async () => {
				for await (const event of ctx.service.intentFulfill(
					[
						{ subquery: QUERY, intent: intent("good") },
						{ subquery: QUERY, intent: intent("bad") },
					],
					ctx.thread,
					QUERY,
					{ priorResults: [] },
				)) {
					events.push(event);
				}
			})(),
		).rejects.toThrow("mid-stream failure");
		expect(events).toContainEqual(DOC_EVENT);
		expect(events).toContainEqual(OTHER_EVENT);
		expect(ctx.runs).toHaveLength(0);
	});

	it("executors run one after another, their events emitted as they arrive", async () => {
		let release!: () => void;
		const gate = new Promise<void>((r) => {
			release = r;
		});
		const log: string[] = [];
		async function* first(): AsyncGenerator<StreamEvent> {
			log.push("start:first");
			yield DOC_EVENT;
			await gate;
			yield text("첫 결과");
			log.push("end:first");
		}
		async function* second(): AsyncGenerator<StreamEvent> {
			log.push("start:second");
			yield text("둘째 결과");
		}
		const ctx = build({
			onIntentFulfill: ({ triggeredIntent }) =>
				triggeredIntent.intent?.name === "first" ? first() : second(),
		});
		const events: StreamEvent[] = [];
		const done = (async () => {
			for await (const event of ctx.service.intentFulfill(
				[
					{ subquery: QUERY, intent: intent("first") },
					{ subquery: QUERY, intent: intent("second") },
				],
				ctx.thread,
				QUERY,
				{ priorResults: [] },
			)) {
				events.push(event);
			}
		})();
		await new Promise((r) => setImmediate(r));
		expect(events).toContainEqual(DOC_EVENT);
		expect(log).toEqual(["start:first"]);
		release();
		await done;
		expect(log).toEqual(["start:first", "end:first", "start:second"]);
		expect(ctx.runs[0].messages[0].history).toEqual([
			{ role: MessageRole.MODEL, text: "첫 결과" },
			{ role: MessageRole.MODEL, text: "둘째 결과" },
		]);
	});

	it("calls each hook only after earlier executors finished, with their results in history", async () => {
		const log: string[] = [];
		const histories: Record<string, unknown> = {};
		async function* first(): AsyncGenerator<StreamEvent> {
			yield text("첫 결과");
			log.push("end:first");
		}
		const ctx = build({
			onIntentFulfill: ({ triggeredIntent, history }) => {
				const name = triggeredIntent.intent?.name as string;
				log.push(`hook:${name}`);
				histories[name] = history;
				return name === "first" ? first() : workflowOf(text("둘째 결과"));
			},
		});
		await fulfill(ctx, [
			{ subquery: QUERY, intent: intent("first") },
			{ subquery: QUERY, intent: intent("second") },
		]);
		expect(log).toEqual(["hook:first", "end:first", "hook:second"]);
		expect(histories.first).toEqual([]);
		expect(histories.second).toEqual([
			{ role: MessageRole.MODEL, text: "첫 결과" },
		]);
	});

	it("closes an executor's stream when the consumer stops mid-executor", async () => {
		let closed = false;
		async function* executor(): AsyncGenerator<StreamEvent> {
			try {
				yield DOC_EVENT;
				yield text("never read");
			} finally {
				closed = true;
			}
		}
		const ctx = build({
			onIntentFulfill: ({ triggeredIntent }) =>
				triggeredIntent.intent?.name === "a" ? executor() : undefined,
		});
		for await (const event of ctx.service.intentFulfill(
			[
				{ subquery: QUERY, intent: intent("a") },
				{ subquery: QUERY, intent: intent("b") },
			],
			ctx.thread,
			QUERY,
			{ priorResults: [] },
		)) {
			if (event.event === "document_id") break;
		}
		expect(closed).toBe(true);
	});

	it("saves partial text once with interrupted:true when aborted", async () => {
		const controller = new AbortController();
		const ctx = build({
			loop: async function* () {
				yield text("부분 답변");
				controller.abort();
				return { toolCallsExecuted: 0 };
			},
		});
		await fulfill(ctx, [{ subquery: QUERY, intent: intent("sales") }], controller.signal);
		expect(ctx.runs[0].signal).toBe(controller.signal);
		expect(ctx.addMessagesToThread).toHaveBeenCalledTimes(1);
		expect(savedTexts(ctx)).toEqual([
			{ role: MessageRole.MODEL, text: "부분 답변" },
		]);
		expect(savedMetadata(ctx)[0]?.interrupted).toBe(true);
	});

	it("saves partial text once with interrupted:true when the consumer closes the stream", async () => {
		const ctx = build({
			loop: async function* () {
				yield text("부분 답변");
				yield text("나머지");
				return { toolCallsExecuted: 0 };
			},
		});
		const stream = ctx.service.intentFulfill(
			[{ subquery: QUERY, intent: intent("sales") }],
			ctx.thread,
			QUERY,
			{ priorResults: [] },
		);
		for await (const event of stream) {
			if (event.event === "text_chunk") break;
		}
		expect(ctx.addMessagesToThread).toHaveBeenCalledTimes(1);
		expect(savedTexts(ctx)).toEqual([
			{ role: MessageRole.MODEL, text: "부분 답변" },
		]);
		expect(savedMetadata(ctx)[0]?.interrupted).toBe(true);
	});

	it("saves partial text and rethrows when the loop throws", async () => {
		const ctx = build({
			loop: async function* () {
				yield text("부분 답변");
				throw new Error("model failed");
			},
		});
		await expect(
			fulfill(ctx, [{ subquery: QUERY, intent: intent("sales") }]),
		).rejects.toThrow("model failed");
		expect(ctx.addMessagesToThread).toHaveBeenCalledTimes(1);
		expect(savedTexts(ctx)).toEqual([
			{ role: MessageRole.MODEL, text: "부분 답변" },
		]);
		expect(savedMetadata(ctx)[0]?.interrupted).toBe(true);
	});

	it("saves nothing when interrupted before any text", async () => {
		const controller = new AbortController();
		const ctx = build({
			loop: async function* () {
				controller.abort();
				return { toolCallsExecuted: 0 };
			},
		});
		await fulfill(ctx, [{ subquery: QUERY, intent: intent("sales") }], controller.signal);
		expect(ctx.addMessagesToThread).not.toHaveBeenCalled();
	});

	describe("abort before and between steps", () => {
		it("already aborted → no executor, no loop, nothing saved", async () => {
			const controller = new AbortController();
			controller.abort();
			const onIntentFulfill = jest.fn(() => workflowOf(text("결과")));
			const onIntentFallback = jest.fn(() => workflowOf(text("폴백")));
			const ctx = build({ onIntentFulfill, onIntentFallback });
			await fulfill(ctx, [{ subquery: QUERY, intent: intent("a") }], controller.signal);
			await fulfill(ctx, [{ subquery: QUERY }], controller.signal);
			await fulfill(
				ctx,
				[
					{ subquery: QUERY, intent: intent("a") },
					{ subquery: QUERY, intent: intent("b") },
				],
				controller.signal,
			);
			expect(onIntentFulfill).not.toHaveBeenCalled();
			expect(onIntentFallback).not.toHaveBeenCalled();
			expect(ctx.runs).toHaveLength(0);
			expect(ctx.addMessagesToThread).not.toHaveBeenCalled();
		});

		it("aborted during the first executor → the next executor and the loop do not start", async () => {
			const controller = new AbortController();
			const called: string[] = [];
			const ctx = build({
				onIntentFulfill: ({ triggeredIntent }) => {
					const name = triggeredIntent.intent?.name as string;
					called.push(name);
					if (name !== "first") return undefined;
					return (async function* () {
						yield text("첫 결과");
						controller.abort();
					})();
				},
			});
			await fulfill(
				ctx,
				[
					{ subquery: QUERY, intent: intent("first") },
					{ subquery: QUERY, intent: intent("second") },
				],
				controller.signal,
			);
			expect(called).toEqual(["first"]);
			expect(ctx.runs).toHaveLength(0);
			// Executor text is withheld in multi mode, so there is no text to save.
			expect(ctx.addMessagesToThread).not.toHaveBeenCalled();
		});

		it("single workflow failing after an abort → no loop fallback", async () => {
			const controller = new AbortController();
			const ctx = build({
				workflow: async function* () {
					controller.abort();
					throw new Error("aborted");
				},
			});
			await fulfill(
				ctx,
				[{ subquery: QUERY, intent: intent("report", { workflowId: "wf-1" }) }],
				controller.signal,
			);
			expect(ctx.runs).toHaveLength(0);
			expect(ctx.addMessagesToThread).not.toHaveBeenCalled();
		});

		it("hooks receive the signal in their context", async () => {
			const signal = new AbortController().signal;
			const seen: Array<AbortSignal | undefined> = [];
			const ctx = build({
				onIntentFulfill: (c) => {
					seen.push(c.signal);
					return undefined;
				},
				onIntentFallback: (c) => {
					seen.push(c.signal);
					return undefined;
				},
			});
			await fulfill(ctx, [{ subquery: QUERY, intent: intent("a") }], signal);
			await fulfill(ctx, [{ subquery: QUERY }], signal);
			expect(seen).toEqual([signal, signal]);
		});
	});

	it("a completed run has no interrupted flag", async () => {
		const ctx = build();
		await fulfill(ctx, [{ subquery: QUERY, intent: intent("sales") }]);
		expect(ctx.addMessagesToThread).toHaveBeenCalledTimes(1);
		expect(savedMetadata(ctx)[0]?.interrupted).toBeUndefined();
	});
});

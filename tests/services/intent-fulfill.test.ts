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
};

function build(options?: {
	onIntentFallback?: OnIntentFallback;
	onIntentFulfill?: OnIntentFulfill;
	workflow?: () => AsyncGenerator<StreamEvent>;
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
) {
	const events: StreamEvent[] = [];
	for await (const event of ctx.service.intentFulfill(
		intents,
		ctx.thread,
		QUERY,
		{ priorResults: [] },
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
						{ subquery: QUERY, intent: intent("bad") },
						{ subquery: QUERY, intent: intent("good") },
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

	it("executor events are emitted as they arrive, before slower executors finish", async () => {
		let release!: () => void;
		const gate = new Promise<void>((r) => {
			release = r;
		});
		async function* slow(): AsyncGenerator<StreamEvent> {
			await gate;
			yield text("느린 결과");
		}
		const ctx = build({
			onIntentFulfill: ({ triggeredIntent }) =>
				triggeredIntent.intent?.name === "slow" ? slow() : workflowOf(DOC_EVENT),
		});
		const events: StreamEvent[] = [];
		const done = (async () => {
			for await (const event of ctx.service.intentFulfill(
				[
					{ subquery: QUERY, intent: intent("slow") },
					{ subquery: QUERY, intent: intent("fast") },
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
		release();
		await done;
		expect(ctx.runs).toHaveLength(1);
	});
});

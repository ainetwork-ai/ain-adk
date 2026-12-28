import { setManifest } from "@/config/manifest";
import type { MemoryModule, ModelModule } from "@/modules";
import { IntentFulfillService } from "@/services/intents/fulfill.service";
import type { ToolCallingService } from "@/services/tool-calling.service";
import type { WorkflowExecutionService } from "@/services/workflow-execution.service";
import {
	type ThreadObject,
	ThreadType,
	type TriggeredIntent,
} from "@/types/memory";
import type { StreamEvent } from "@/types/stream";

const THREAD: ThreadObject = {
	type: ThreadType.CHAT,
	userId: "chat-user",
	threadId: "thread-1",
	title: "채팅",
	messages: [],
};

const BASE_INTENT = {
	id: "intent-1",
	name: "weekly-report",
	description: "주간 리포트 요청",
	status: "active",
	prompt: "리포트를 작성해줘",
};

const SUBQUERY = "이번 주 리포트 만들어줘";

const LOOP_TEXT = { event: "text_chunk", data: { delta: "프롬프트 응답" } };

function build(withWorkflowService = true) {
	const workflowExecutionService = {
		executeIntentWorkflowStream: jest.fn(),
	} as unknown as WorkflowExecutionService;
	const toolCallingService = {
		getTools: jest.fn(async () => []),
		run: jest.fn(async function* () {
			yield LOOP_TEXT;
			return { toolCallsExecuted: 0 };
		}),
	} as unknown as ToolCallingService;
	const service = new IntentFulfillService(
		{
			getModel: () => ({ generateMessages: () => [] }),
		} as unknown as ModelModule,
		{
			getAgentMemory: () => undefined,
			getThreadMemory: () => ({ addMessagesToThread: jest.fn() }),
		} as unknown as MemoryModule,
		toolCallingService,
		undefined,
		undefined,
		withWorkflowService ? workflowExecutionService : undefined,
	);
	return { service, workflowExecutionService, run: toolCallingService.run };
}

async function fulfill(
	service: IntentFulfillService,
	triggeredIntent: TriggeredIntent,
) {
	const events: StreamEvent[] = [];
	for await (const event of service.intentFulfill(
		[triggeredIntent],
		{ ...THREAD, messages: [] },
		SUBQUERY,
		{ priorResults: [] },
	)) {
		// Compare the compatibility events; the canonical message lifecycle is
		// covered in intent-fulfill.test.ts.
		if (
			!["thinking_process", "message_start", "part_delta", "message_complete"].includes(
				event.event,
			)
		) {
			events.push(event);
		}
	}
	return events;
}

beforeAll(() => setManifest({ name: "TestAgent", description: "test" }));

describe("intent workflow dispatch", () => {
	it("routes to the workflow engine with the subquery when intent.workflowId is set", async () => {
		const { service, workflowExecutionService, run } = build();
		(
			workflowExecutionService.executeIntentWorkflowStream as jest.Mock
		).mockImplementation(async function* () {
			yield { event: "text_chunk", data: { delta: "워크플로우 응답" } };
		});

		const events = await fulfill(service, {
			subquery: SUBQUERY,
			intent: { ...BASE_INTENT, workflowId: "wf-1" },
		});

		expect(
			workflowExecutionService.executeIntentWorkflowStream,
		).toHaveBeenCalledWith(
			"wf-1",
			expect.objectContaining({ threadId: THREAD.threadId }),
			SUBQUERY,
			undefined,
		);
		expect(run).not.toHaveBeenCalled();
		expect(events).toEqual([
			{ event: "text_chunk", data: { delta: "워크플로우 응답" } },
		]);
	});

	it("keeps the prompt path when workflowId is absent", async () => {
		const { service, workflowExecutionService, run } = build();
		const events = await fulfill(service, {
			subquery: SUBQUERY,
			intent: { ...BASE_INTENT },
		});
		expect(
			workflowExecutionService.executeIntentWorkflowStream,
		).not.toHaveBeenCalled();
		expect(run).toHaveBeenCalledTimes(1);
		expect(events).toEqual([LOOP_TEXT]);
	});

	it("falls back to the prompt path when the workflow fails before yielding", async () => {
		const { service, workflowExecutionService, run } = build();
		(
			workflowExecutionService.executeIntentWorkflowStream as jest.Mock
		).mockImplementation(async function* () {
			throw new Error("User workflow or template not found: wf-1");
		});

		const events = await fulfill(service, {
			subquery: SUBQUERY,
			intent: { ...BASE_INTENT, workflowId: "wf-1" },
		});

		expect(run).toHaveBeenCalledTimes(1);
		expect(events).toEqual([LOOP_TEXT]);
	});

	it("rethrows when the workflow fails after streaming started", async () => {
		const { service, workflowExecutionService, run } = build();
		(
			workflowExecutionService.executeIntentWorkflowStream as jest.Mock
		).mockImplementation(async function* () {
			yield { event: "text_chunk", data: { delta: "부분 결과" } };
			throw new Error("task failed");
		});

		await expect(
			fulfill(service, {
				subquery: SUBQUERY,
				intent: { ...BASE_INTENT, workflowId: "wf-1" },
			}),
		).rejects.toThrow("task failed");
		expect(run).not.toHaveBeenCalled();
	});

	it("uses prompt path when workflowExecutionService is not wired", async () => {
		const { service, run } = build(false);
		const events = await fulfill(service, {
			subquery: SUBQUERY,
			intent: { ...BASE_INTENT, workflowId: "wf-1" },
		});
		expect(run).toHaveBeenCalledTimes(1);
		expect(events).toEqual([LOOP_TEXT]);
	});
});

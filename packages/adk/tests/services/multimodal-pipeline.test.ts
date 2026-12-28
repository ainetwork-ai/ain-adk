import { setManifest } from "@/config/manifest";
import type { MemoryModule, ModelModule } from "@/modules";
import { IntentFulfillService } from "@/services/intents/fulfill.service";
import type { IntentTriggerService } from "@/services/intents/trigger.service";
import { QueryService } from "@/services/query.service";
import type { ToolCallingService } from "@/services/tool-calling.service";
import type { WorkflowExecutionService } from "@/services/workflow-execution.service";
import {
	type ArtifactContentPart,
	type CanonicalMessageObject,
	MessageRole,
	type ThreadObject,
	ThreadType,
} from "@/types/memory";
import type { TurnContext } from "@/types/model-context";
import type { StreamEvent } from "@/types/stream";
import { createModelInputMessage } from "@/utils/message";
import { toModelHistory } from "@/utils/model-context";

// The multimodal layer on the 0.9 pipeline: canonical message events, saved
// artifact references, and the turn's input reaching the model and the tools.

const artifact: ArtifactContentPart = {
	kind: "artifact",
	artifactId: "art-1",
	name: "chart.png",
	mimeType: "image/png",
	size: 3,
};
const text = (delta: string): StreamEvent => ({
	event: "text_chunk",
	data: { delta },
});
const newThread = (): ThreadObject => ({
	type: ThreadType.CHAT,
	userId: "u1",
	threadId: "t1",
	title: "채팅",
	messages: [],
});

async function drain<T>(gen: AsyncGenerator<StreamEvent, T>) {
	const events: StreamEvent[] = [];
	let next = await gen.next();
	while (!next.done) {
		events.push(next.value);
		next = await gen.next();
	}
	return { events, result: next.value };
}

function buildFulfill(options: {
	loop?: () => AsyncGenerator<StreamEvent, { toolCallsExecuted: number }>;
	workflow?: () => AsyncGenerator<StreamEvent>;
}) {
	const generateMessages = jest.fn(async (params: unknown) => [params]);
	const addMessagesToThread = jest.fn(async () => undefined);
	const run = jest.fn(
		options.loop ??
			async function* () {
				yield text("답변");
				return { toolCallsExecuted: 0 };
			},
	);
	const service = new IntentFulfillService(
		{ getModel: () => ({ generateMessages }) } as unknown as ModelModule,
		{
			getAgentMemory: () => undefined,
			getThreadMemory: () => ({ addMessagesToThread }),
		} as unknown as MemoryModule,
		{ getTools: jest.fn(async () => []), run } as unknown as ToolCallingService,
		undefined,
		undefined,
		options.workflow
			? ({
					executeIntentWorkflowStream: jest.fn(options.workflow),
				} as unknown as WorkflowExecutionService)
			: undefined,
	);
	return { service, generateMessages, addMessagesToThread, run };
}

beforeAll(() => setManifest({ name: "TestAgent", description: "test" }));

describe("IntentFulfillService canonical message", () => {
	it("streams one canonical message alongside text_chunk and returns the saved message", async () => {
		const ctx = buildFulfill({
			loop: async function* () {
				yield text("안녕");
				yield { event: "artifact_ready", data: artifact };
				yield { event: "artifact_ready", data: artifact }; // repeated: saved once
				yield text("하세요");
				return { toolCallsExecuted: 1 };
			},
		});
		const thread = newThread();

		const { events, result } = await drain(
			ctx.service.intentFulfill([{ subquery: "q" }], thread, "q", {
				priorResults: [],
			}),
		);

		const messageId = result?.messageId as string;
		const delta = (d: string): StreamEvent => ({
			event: "part_delta",
			data: { messageId, partIndex: 0, part: { kind: "text" }, delta: d },
		});
		expect(events).toEqual([
			{ event: "message_start", data: { messageId, role: MessageRole.MODEL } },
			delta("안녕"),
			text("안녕"),
			{ event: "artifact_ready", data: artifact },
			{ event: "artifact_ready", data: artifact },
			delta("하세요"),
			text("하세요"),
			{ event: "message_complete", data: { message: result } },
		]);
		expect(result?.parts).toEqual([{ kind: "text", text: "안녕하세요" }, artifact]);
		expect(ctx.addMessagesToThread).toHaveBeenCalledWith("u1", "t1", [result]);
		expect(thread.messages).toEqual([result]);
	});

	it("emits a single canonical message for an intent-mapped workflow", async () => {
		const inner = createModelInputMessage({ text: "워크플로우 응답" });
		const ctx = buildFulfill({
			workflow: async function* () {
				yield {
					event: "message_start",
					data: { messageId: inner.messageId, role: MessageRole.MODEL },
				};
				yield text("워크플로우 응답");
				yield { event: "message_complete", data: { message: inner } };
			},
		});

		const { events, result } = await drain(
			ctx.service.intentFulfill(
				[
					{
						subquery: "q",
						intent: {
							id: "i1",
							name: "report",
							description: "",
							status: "active",
							workflowId: "wf-1",
						},
					},
				],
				newThread(),
				"q",
				{ priorResults: [] },
			),
		);

		const ids = events.flatMap((e) =>
			e.event === "message_start" || e.event === "part_delta"
				? [e.data.messageId]
				: e.event === "message_complete"
					? [e.data.message.messageId]
					: [],
		);
		expect(ids).toEqual([result?.messageId, result?.messageId, result?.messageId]);
		expect(result?.messageId).not.toBe(inner.messageId);
	});

	it("hands the turn's input and artifact loader to the model, and its artifacts to the tools", async () => {
		const input: CanonicalMessageObject = {
			...createModelInputMessage({ text: "이 그림 설명해줘" }),
		};
		input.parts.push(artifact);
		const resolveArtifactContent = jest.fn();
		const ctx = buildFulfill({});

		await drain(
			ctx.service.intentFulfill([{ subquery: "q" }], newThread(), "q", {
				priorResults: [],
				input,
				resolveArtifactContent,
			}),
		);

		expect(ctx.generateMessages).toHaveBeenCalledWith(
			expect.objectContaining({ query: "q", input, resolveArtifactContent }),
		);
		expect(ctx.run.mock.calls[0][0]).toMatchObject({ attachments: [artifact] });
	});

	it("keeps artifacts away from the tools when the loader is withheld", async () => {
		const input = createModelInputMessage({ text: "q" });
		input.parts.push(artifact);
		const ctx = buildFulfill({});

		await drain(
			ctx.service.intentFulfill([{ subquery: "q" }], newThread(), "q", {
				priorResults: [],
				input,
			}),
		);

		expect(ctx.run.mock.calls[0][0].attachments).toBeUndefined();
	});
});

describe("QueryService structured input", () => {
	const input = {
		parts: [{ kind: "text" as const, text: "이 그림 설명해줘" }, artifact],
	};

	function buildQuery(piiService?: unknown, routed: string[] = []) {
		const final = createModelInputMessage({ text: "답", role: MessageRole.MODEL });
		const addMessagesToThread = jest.fn(async () => undefined);
		let turn: TurnContext | undefined;
		const intentFulfill = jest.fn(async function* (
			_intents: unknown,
			_thread: unknown,
			_query: unknown,
			t: TurnContext,
		) {
			turn = t;
			return final;
		});
		const service = new QueryService(
			{} as unknown as ModelModule,
			{
				getDocumentMemory: () => undefined,
				getThreadMemory: () => ({
					getThread: async () => newThread(),
					addMessagesToThread,
				}),
			} as unknown as MemoryModule,
			{
				intentTriggering: async (query: string) => {
					routed.push(query);
					return { intents: [{ subquery: query }] };
				},
			} as unknown as IntentTriggerService,
			{ intentFulfill } as unknown as IntentFulfillService,
			piiService as never,
		);
		return {
			service,
			final,
			addMessagesToThread,
			intentFulfill,
			getTurn: () => turn,
		};
	}

	const run = (ctx: ReturnType<typeof buildQuery>) =>
		drain(
			ctx.service.handleQuery(
				{ type: ThreadType.CHAT, userId: "u1", threadId: "t1" },
				{ input, query: "이 그림 설명해줘", resolveArtifactContent: jest.fn() },
			),
		);

	it("stores the input parts, passes them on the turn and returns the final message", async () => {
		const ctx = buildQuery();

		const { result } = await run(ctx);

		expect(result).toBe(ctx.final);
		expect(ctx.getTurn()?.input?.parts).toEqual(input.parts);
		expect(ctx.getTurn()?.resolveArtifactContent).toBeDefined();
		const [user] = (
			ctx.addMessagesToThread.mock.calls[0] as unknown as [
				string,
				string,
				CanonicalMessageObject[],
			]
		)[2];
		expect(user).toMatchObject({ role: MessageRole.USER, parts: input.parts });
	});

	it("routes on the head of a file's extracted text, fulfills with all of it", async () => {
		const routed: string[] = [];
		const ctx = buildQuery(undefined, routed);
		const previewText = `${"가".repeat(500)}${"끝".repeat(1500)}`;
		const parts = [input.parts[0], { ...artifact, previewText }];
		const query = `이 그림 설명해줘\n${previewText}`;

		await drain(
			ctx.service.handleQuery(
				{ type: ThreadType.CHAT, userId: "u1", threadId: "t1" },
				{ input: { parts }, query },
			),
		);

		expect(routed).toHaveLength(1);
		expect(routed[0]).toContain("가".repeat(500));
		expect(routed[0]).not.toContain("끝");
		const [intents, , fulfillQuery, turn] = ctx.intentFulfill.mock
			.calls[0] as unknown as [
			{ subquery: string }[],
			unknown,
			string,
			TurnContext,
		];
		expect(intents[0].subquery).toBe(query);
		expect(fulfillQuery).toBe(query);
		expect(turn.input?.parts[1]).toMatchObject({ previewText });
	});

	it("drops the artifact loader in MASK mode: native bytes cannot be masked", async () => {
		const saved = process.env.PII_FILTER_MODE;
		process.env.PII_FILTER_MODE = "mask";
		try {
			const ctx = buildQuery({
				getMode: () => "mask",
				filterText: async (t: string) => t,
			});
			await run(ctx);
			expect(ctx.getTurn()?.resolveArtifactContent).toBeUndefined();
		} finally {
			if (saved === undefined) delete process.env.PII_FILTER_MODE;
			else process.env.PII_FILTER_MODE = saved;
		}
	});
});

describe("toModelHistory with artifacts", () => {
	it("lists a message's artifact parts next to its text", () => {
		const user = createModelInputMessage({ text: "이 그림" });
		user.parts.push(artifact);
		const thread = { ...newThread(), messages: [user] };

		const [entry] = toModelHistory(thread);

		expect(entry.artifacts).toEqual([artifact]);
		expect(entry.text).toContain("이 그림");
		expect(entry.text).toContain("chart.png");
	});

	it("adds no artifacts key to plain text messages", () => {
		const thread = {
			...newThread(),
			messages: [createModelInputMessage({ text: "안녕" })],
		};
		expect(toModelHistory(thread)).toEqual([
			{ role: MessageRole.USER, text: "안녕" },
		]);
	});
});

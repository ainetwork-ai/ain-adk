import type { BaseModel, MemoryModule, ModelModule } from "@/modules";
import { IntentTriggerService } from "@/services/intents/trigger.service";
import {
	MessageRole,
	type MessageObject,
	type ThreadObject,
	ThreadType,
} from "@/types/memory";
import { loggers } from "@/utils/logger";

const a = { id: "a", name: "a", description: "intent a", status: "active" };
const b = { id: "b", name: "b", description: "intent b", status: "active" };
const query = "a 와 b 를 알려줘";

function setup(content: string, mode?: "single" | "multi") {
	const fetch = jest.fn(async () => ({ content }));
	const generateMessages = jest.fn((input: unknown) => [input]);
	const model = { fetch, generateMessages } as unknown as BaseModel<
		unknown,
		unknown
	>;
	const modelModule = {
		getModel: () => model,
		getModelOptions: () => ({}),
	} as unknown as ModelModule;
	const byName = new Map([
		["a", a],
		["b", b],
	]);
	const memoryModule = {
		getAgentMemory: () => undefined,
		getIntentMemory: () => ({
			listIntents: async () => [a, b],
			getIntentByName: async (name: string) => byName.get(name),
		}),
	} as unknown as MemoryModule;
	const service = new IntentTriggerService(modelModule, memoryModule, mode);
	return { service, fetch, generateMessages };
}

const routed = (...names: string[]) =>
	JSON.stringify({
		intents: names.map((intentName) => ({ intentName, actionPlan: "plan" })),
		actionPlan: "top",
	});

describe("IntentTriggerService", () => {
	let warn: jest.SpyInstance;
	beforeEach(() => {
		warn = jest
			.spyOn(loggers.intent, "warn")
			.mockImplementation(() => loggers.intent);
	});
	afterEach(() => warn.mockRestore());

	it("multi: returns every matched intent with the original query as subquery", async () => {
		const { service } = setup(routed("a", "b"), "multi");
		const { intents } = await service.intentTriggering(query, undefined);
		expect(intents.map((i) => i.intent?.name)).toEqual(["a", "b"]);
		expect(intents.every((i) => i.subquery === query)).toBe(true);
		expect(intents[0].actionPlan).toBe("plan");
	});

	it("single: keeps only the first intent", async () => {
		const { service } = setup(routed("a", "b"), "single");
		const { intents } = await service.intentTriggering(query, undefined);
		expect(intents.map((i) => i.intent?.name)).toEqual(["a"]);
	});

	it("drops unknown intent names and keeps the rest", async () => {
		const { service } = setup(routed("a", "없는이름"), "multi");
		const { intents } = await service.intentTriggering(query, undefined);
		expect(intents.map((i) => i.intent?.name)).toEqual(["a"]);
		expect(warn).toHaveBeenCalledTimes(1);
	});

	it("dedupes a repeated intent", async () => {
		const { service } = setup(routed("a", "a"), "multi");
		const { intents } = await service.intentTriggering(query, undefined);
		expect(intents).toHaveLength(1);
	});

	it("no match → one entry without intent carrying the top-level actionPlan", async () => {
		const { service } = setup('{"intents":[],"actionPlan":"P"}', "multi");
		const { intents } = await service.intentTriggering(query, undefined);
		expect(intents).toEqual([{ subquery: query, actionPlan: "P" }]);
	});

	it("invalid JSON → no-intent fallback and a warning", async () => {
		const { service } = setup("```json{", "multi");
		const { intents } = await service.intentTriggering(query, undefined);
		expect(intents).toEqual([{ subquery: query }]);
		expect(warn).toHaveBeenCalled();
	});

	it("null output → no-intent fallback and a warning", async () => {
		const { service } = setup("null", "multi");
		const { intents } = await service.intentTriggering(query, undefined);
		expect(intents).toEqual([{ subquery: query }]);
		expect(warn).toHaveBeenCalledTimes(1);
	});

	it("non-array intents → no-intent fallback and a warning", async () => {
		const { service } = setup('{"intents":"none"}', "multi");
		const { intents } = await service.intentTriggering(query, undefined);
		expect(intents).toEqual([{ subquery: query }]);
		expect(warn).toHaveBeenCalledTimes(1);
	});

	it("skips malformed items and keeps the valid ones", async () => {
		const { service } = setup(
			'{"intents":[null,{"intentName":"a","actionPlan":"p"}]}',
			"multi",
		);
		const { intents } = await service.intentTriggering(query, undefined);
		expect(intents.map((i) => i.intent?.name)).toEqual(["a"]);
	});

	it("passes responseSchema named intent_routing to the model", async () => {
		const { service, fetch } = setup(routed("a"), "multi");
		await service.intentTriggering(query, undefined);
		const options = (fetch.mock.calls[0] as unknown[])[1] as {
			responseSchema?: { name: string };
		};
		expect(options.responseSchema?.name).toBe("intent_routing");
	});

	it("passes the abort signal to the model call", async () => {
		const { service, fetch } = setup(routed("a"), "multi");
		const signal = new AbortController().signal;
		await service.intentTriggering(query, undefined, signal);
		const options = (fetch.mock.calls[0] as unknown[])[1] as {
			signal?: AbortSignal;
		};
		expect(options.signal).toBe(signal);
	});

	it("transcript excludes thinking labels and uses metadata.query", async () => {
		const msg = (
			id: string,
			role: MessageRole,
			text: string,
			timestamp: number,
			metadata?: Record<string, unknown>,
		): MessageObject => ({
			messageId: id,
			role,
			timestamp,
			content: { type: "text", parts: [text] },
			metadata,
		});
		const thread: ThreadObject = {
			type: ThreadType.CHAT,
			userId: "u",
			threadId: "t",
			title: "t",
			messages: [
				msg("1", MessageRole.USER, "표시용 질문", 1, { query: "실제 질의" }),
				msg("2", MessageRole.MODEL, "생각 라벨", 2, { isThinking: true }),
				msg("3", MessageRole.MODEL, "이전 답변", 3),
			],
		};
		const { service, generateMessages } = setup(routed("a"), "multi");
		await service.intentTriggering(query, thread);
		const input = (generateMessages.mock.calls[0] as unknown[])[0] as {
			query: string;
			history?: unknown;
		};
		expect(input.query).toContain("실제 질의");
		expect(input.query).toContain("이전 답변");
		expect(input.query).not.toContain("생각 라벨");
		expect(input.query).not.toContain("표시용 질문");
		expect(input.history).toBeUndefined();
	});

	describe("structured-output fallback", () => {
		const schemaOf = (fetch: jest.Mock, call: number) =>
			((fetch.mock.calls[call] as unknown[])[1] as { responseSchema?: unknown })
				.responseSchema;
		const httpError = (status: number) =>
			Object.assign(new Error(`HTTP ${status}`), { status });

		it("400 → retries without schema and skips the schema on later calls", async () => {
			const { service, fetch } = setup(routed("a"), "multi");
			fetch.mockImplementationOnce(async () => {
				throw httpError(400);
			});
			const { intents } = await service.intentTriggering(query, undefined);
			expect(intents.map((i) => i.intent?.name)).toEqual(["a"]);
			expect(fetch).toHaveBeenCalledTimes(2);
			expect(schemaOf(fetch, 0)).toBeDefined();
			expect(schemaOf(fetch, 1)).toBeUndefined();
			await service.intentTriggering(query, undefined);
			expect(fetch).toHaveBeenCalledTimes(3);
			expect(schemaOf(fetch, 2)).toBeUndefined();
		});

		it("non-400 error → retried once, schema sent again next call", async () => {
			const { service, fetch } = setup(routed("a"), "multi");
			fetch.mockImplementationOnce(async () => {
				throw httpError(500);
			});
			const { intents } = await service.intentTriggering(query, undefined);
			expect(intents.map((i) => i.intent?.name)).toEqual(["a"]);
			expect(schemaOf(fetch, 1)).toBeUndefined();
			await service.intentTriggering(query, undefined);
			expect(schemaOf(fetch, 2)).toBeDefined();
		});

		it("both attempts fail → the retry's error propagates", async () => {
			const { service, fetch } = setup(routed("a"), "multi");
			fetch
				.mockImplementationOnce(async () => {
					throw httpError(400);
				})
				.mockImplementationOnce(async () => {
					throw new Error("second");
				});
			await expect(service.intentTriggering(query, undefined)).rejects.toThrow(
				"second",
			);
			expect(fetch).toHaveBeenCalledTimes(2);
		});

		it("aborted signal → no retry", async () => {
			const { service, fetch } = setup(routed("a"), "multi");
			const controller = new AbortController();
			fetch.mockImplementationOnce(async () => {
				controller.abort();
				throw new Error("aborted");
			});
			await expect(
				service.intentTriggering(query, undefined, controller.signal),
			).rejects.toThrow("aborted");
			expect(fetch).toHaveBeenCalledTimes(1);
		});

		it("parses JSON wrapped in a markdown code fence", async () => {
			const { service } = setup(`\`\`\`json\n${routed("a")}\n\`\`\``, "multi");
			const { intents } = await service.intentTriggering(query, undefined);
			expect(intents.map((i) => i.intent?.name)).toEqual(["a"]);
		});
	});

	it("result carries only the intent set", async () => {
		const { service } = setup(routed("a"), "multi");
		const result = await service.intentTriggering(query, undefined);
		expect(Object.keys(result)).toEqual(["intents"]);
	});

	it("shows routing only the head of an earlier file's extracted text", async () => {
		const { service, generateMessages } = setup(routed("a"), "multi");
		const thread = {
			type: ThreadType.CHAT,
			userId: "u",
			threadId: "t",
			title: "",
			messages: [
				{
					schemaVersion: 2,
					messageId: "m1",
					role: MessageRole.USER,
					timestamp: 1,
					parts: [
						{ kind: "text", text: "이 파일 봐줘" },
						{
							kind: "artifact",
							artifactId: "art-1",
							name: "보고서.docx",
							previewText: `${"가".repeat(500)}${"끝".repeat(1500)}`,
						},
					],
				},
			],
		} as unknown as ThreadObject;

		await service.intentTriggering(query, thread);

		const [{ query: prompt }] = generateMessages.mock.calls[0] as unknown as [
			{ query: string },
		];
		expect(prompt).toContain("보고서.docx");
		expect(prompt).toContain("가".repeat(500));
		expect(prompt).not.toContain("끝");
		expect(thread.messages[0]).toMatchObject({
			parts: [{}, { previewText: expect.stringContaining("끝") }],
		});
	});
});

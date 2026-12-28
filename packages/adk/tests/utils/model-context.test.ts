import { toModelHistory } from "@/utils/model-context";
import {
	MessageRole,
	type MessageObject,
	type ThreadObject,
	ThreadType,
} from "@/types/memory";

function msg(
	id: string,
	role: MessageRole,
	parts: unknown[],
	timestamp: number,
	metadata?: Record<string, unknown>,
	type = "text",
): MessageObject {
	return {
		messageId: id,
		role,
		content: { type, parts },
		timestamp,
		metadata,
	} as MessageObject;
}

function thread(messages: MessageObject[]): ThreadObject {
	return {
		userId: "u1",
		threadId: "t1",
		type: ThreadType.CHAT,
		title: "t",
		messages,
	};
}

describe("toModelHistory", () => {
	it("skips stored thinking messages", () => {
		const t = thread([
			msg("1", MessageRole.USER, ["q1"], 1),
			msg("2", MessageRole.MODEL, ["라벨"], 2, { isThinking: true }),
			msg("3", MessageRole.MODEL, ["a1"], 3),
		]);
		expect(toModelHistory(t)).toEqual([
			{ role: MessageRole.USER, text: "q1" },
			{ role: MessageRole.MODEL, text: "a1" },
		]);
	});

	it("prefers metadata.query over display text", () => {
		const t = thread([
			msg("1", MessageRole.USER, ["짧은 라벨"], 1, { query: "실제 질의" }),
		]);
		expect(toModelHistory(t)[0].text).toBe("실제 질의");
	});

	it("flattens document parts to a label, never an object", () => {
		const t = thread([
			msg(
				"1",
				MessageRole.USER,
				[{ type: "document", documentId: "d1", title: "보고서" }],
				1,
				undefined,
				"document",
			),
		]);
		const text = toModelHistory(t)[0].text;
		expect(text).toBe("[문서: 보고서]");
		expect(typeof text).toBe("string");
	});

	it("returns an empty string for a message with no parts", () => {
		const t = thread([msg("1", MessageRole.USER, [], 1)]);
		expect(toModelHistory(t)).toEqual([{ role: MessageRole.USER, text: "" }]);
	});

	it("orders by timestamp without mutating the thread", () => {
		const t = thread([
			msg("b", MessageRole.MODEL, ["b"], 2),
			msg("c", MessageRole.USER, ["c"], 3),
			msg("a", MessageRole.USER, ["a"], 1),
		]);
		expect(toModelHistory(t).map((m) => m.text)).toEqual(["a", "b", "c"]);
		expect(t.messages.map((m) => m.messageId)).toEqual(["b", "c", "a"]);
	});

	it("appends attached documents then prior results", () => {
		const t = thread([msg("1", MessageRole.USER, ["q"], 1)]);
		const out = toModelHistory(t, {
			attachedDocuments: "DOC",
			priorResults: ["R1", "R2"],
		});
		expect(out.slice(-3)).toEqual([
			{ role: MessageRole.USER, text: "DOC" },
			{ role: MessageRole.MODEL, text: "R1" },
			{ role: MessageRole.MODEL, text: "R2" },
		]);
	});

	it("returns [] for an undefined thread and no turn", () => {
		expect(toModelHistory(undefined)).toEqual([]);
	});
});

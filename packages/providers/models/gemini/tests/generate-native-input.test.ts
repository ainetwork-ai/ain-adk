import {
	type CanonicalMessageObject,
	MessageRole,
} from "@ainetwork/adk/types/memory";
import type { ContextMessage } from "@ainetwork/adk/types/model-context";
import { GeminiModel } from "../index";

function makeProvider(): GeminiModel {
	return new GeminiModel({ apiKey: "k", modelName: "m" });
}

function inputWith(mimeType: string, size?: number): CanonicalMessageObject {
	return {
		messageId: "in-1",
		role: "USER" as CanonicalMessageObject["role"],
		timestamp: 1,
		schemaVersion: 2,
		parts: [
			{ kind: "text", text: "이 사진 설명해줘" },
			{ kind: "artifact", artifactId: "art-1", mimeType, size },
		],
	};
}

const QUERY = "이 사진 설명해줘";
const bytes = () =>
	jest.fn(async () => ({
		body: new Uint8Array([1, 2, 3]),
		mimeType: "image/png",
	}));

describe("GeminiModel.generateMessages native artifact input", () => {
	it("adds an inlineData part for a loaded image artifact", async () => {
		const resolve = bytes();
		const messages = await makeProvider().generateMessages({
			query: QUERY,
			input: inputWith("image/png", 3),
			resolveArtifactContent: resolve,
		});

		expect(resolve).toHaveBeenCalledWith("art-1");
		expect(messages.at(-1)).toEqual({
			role: "user",
			parts: [
				{ text: QUERY },
				{ inlineData: { mimeType: "image/png", data: "AQID" } },
			],
		});
	});

	it("adds an inlineData part for a PDF artifact", async () => {
		const messages = await makeProvider().generateMessages({
			query: QUERY,
			input: inputWith("application/pdf", 3),
			resolveArtifactContent: bytes(),
		});

		expect(messages.at(-1)?.parts?.[1]).toEqual({
			inlineData: { mimeType: "application/pdf", data: "AQID" },
		});
	});

	it("keeps string content for an unsupported mime type without loading", async () => {
		const resolve = bytes();
		const messages = await makeProvider().generateMessages({
			query: QUERY,
			input: inputWith("text/csv", 3),
			resolveArtifactContent: resolve,
		});

		expect(resolve).not.toHaveBeenCalled();
		expect(messages.at(-1)).toEqual({ role: "user", parts: [{ text: QUERY }] });
	});

	it("keeps string content when the loader throws", async () => {
		const messages = await makeProvider().generateMessages({
			query: QUERY,
			input: inputWith("image/png", 3),
			resolveArtifactContent: jest.fn(async () => {
				throw new Error("gone");
			}),
		});

		expect(messages.at(-1)).toEqual({ role: "user", parts: [{ text: QUERY }] });
	});

	it("skips artifacts over the 14MB budget or without a size", async () => {
		for (const size of [14 * 1024 * 1024 + 1, undefined]) {
			const resolve = bytes();
			const messages = await makeProvider().generateMessages({
				query: QUERY,
				input: inputWith("image/png", size),
				resolveArtifactContent: resolve,
			});

			expect(resolve).not.toHaveBeenCalled();
			expect(messages.at(-1)).toEqual({
				role: "user",
				parts: [{ text: QUERY }],
			});
		}
	});

	it("does not load artifacts when nativeInput is disabled", async () => {
		const resolve = bytes();
		const messages = await new GeminiModel({
			apiKey: "k",
			modelName: "m",
			nativeInput: false,
		}).generateMessages({
			query: QUERY,
			input: inputWith("image/png", 3),
			resolveArtifactContent: resolve,
		});

		expect(resolve).not.toHaveBeenCalled();
		expect(messages.at(-1)).toEqual({ role: "user", parts: [{ text: QUERY }] });
	});

	it("keeps string content when no loader is given", async () => {
		const messages = await makeProvider().generateMessages({
			query: QUERY,
			input: inputWith("image/png", 3),
		});

		expect(messages.at(-1)).toEqual({ role: "user", parts: [{ text: QUERY }] });
	});
});

function historyWith(sizes: Record<string, number>): ContextMessage[] {
	const user = (artifactId: string): ContextMessage => ({
		role: MessageRole.USER,
		text: `look at ${artifactId}`,
		artifacts: [
			{
				kind: "artifact",
				artifactId,
				mimeType: "image/png",
				size: sizes[artifactId],
			},
		],
	});
	return [user("old"), { role: MessageRole.MODEL, text: "ok" }, user("new")];
}

describe("GeminiModel.generateMessages history files", () => {
	const inline = { inlineData: { mimeType: "image/png", data: "AQID" } };

	it("keeps earlier files on the turn they were sent in", async () => {
		const messages = await makeProvider().generateMessages({
			query: "and now?",
			history: historyWith({ old: 3, new: 3 }),
			resolveArtifactContent: bytes(),
		});

		expect(messages[0].parts?.[1]).toEqual(inline);
		expect(messages[1].parts).toHaveLength(1);
		expect(messages[2].parts?.[1]).toEqual(inline);
		expect(messages[3]).toEqual({ role: "user", parts: [{ text: "and now?" }] });
	});

	it("drops the oldest file first when the byte budget runs out", async () => {
		const resolve = bytes();
		const messages = await makeProvider().generateMessages({
			query: "and now?",
			history: historyWith({ old: 8 * 1024 * 1024, new: 8 * 1024 * 1024 }),
			resolveArtifactContent: resolve,
		});

		expect(resolve.mock.calls).toEqual([["new"]]);
		expect(messages[0].parts).toHaveLength(1);
		expect(messages[2].parts).toHaveLength(2);
	});
});

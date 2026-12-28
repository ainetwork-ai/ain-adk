import { MessageRole } from "@ainetwork/adk/types/memory";
import { AzureOpenAI } from "../index";

function makeProvider(): AzureOpenAI {
	return new AzureOpenAI({
		endpoint: "https://example.azure.test",
		apiKey: "test-key",
		apiVersion: "2024-10-21",
		modelName: "gpt-test",
	});
}

describe("AzureOpenAI.generateMessages history", () => {
	it("maps history entries to role/content in order", () => {
		const messages = makeProvider().generateMessages({
			query: "next",
			systemPrompt: "sys",
			history: [
				{ role: MessageRole.USER, text: "q" },
				{ role: MessageRole.MODEL, text: "a" },
			],
		});

		expect(messages).toEqual([
			{ role: "system", content: "sys" },
			{ role: "user", content: "q" },
			{ role: "assistant", content: "a" },
			{ role: "user", content: "next" },
		]);
	});

	it("does not read message metadata", () => {
		// Entries carry only role and text; there is no metadata to consult.
		const messages = makeProvider().generateMessages({
			query: "next",
			history: [{ role: MessageRole.USER, text: "plain" }],
		});

		expect(messages).toEqual([
			{ role: "user", content: "plain" },
			{ role: "user", content: "next" },
		]);
	});
});

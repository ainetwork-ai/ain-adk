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
	it("maps history entries to role/content in order", async () => {
		const messages = await makeProvider().generateMessages({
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

	it("does not read message metadata", async () => {
		// Entries carry only role and text; there is no metadata to consult.
		const messages = await makeProvider().generateMessages({
			query: "next",
			history: [{ role: MessageRole.USER, text: "plain" }],
		});

		expect(messages).toEqual([
			{ role: "user", content: "plain" },
			{ role: "user", content: "next" },
		]);
	});

	// History TOOL entries carry no tool_call_id, so a "tool" turn would be
	// rejected; they are replayed as assistant text.
	it("replays a TOOL history entry as assistant text", async () => {
		const messages = await makeProvider().generateMessages({
			query: "next",
			history: [{ role: MessageRole.TOOL, text: "도구 결과" }],
		});
		expect(messages[0]).toEqual({ role: "assistant", content: "도구 결과" });
	});
});

import type { MemoryModule } from "@/modules";

const DEFAULT_SINGLE = `Instructions:
1. Select the single most appropriate intent from the available intent list
2. If no intent matches well, return an empty intents array
3. Select an intent only when answering the question requires doing that intent's work. A greeting, small talk, or a question about what you can do or about the intents themselves needs no intent: return an empty intents array
4. Provide a 2-3 sentence action plan describing what will be done
`;

const DEFAULT_MULTI = `Instructions:
1. Review the available intent list to understand what each intent can handle
2. Select every intent from the list that is relevant to the user's question
3. If no intent matches well, return an empty intents array; do not force-fit the question into an intent
4. Select an intent only when answering the question requires doing that intent's work. A greeting, small talk, or a question about what you can do or about the intents themselves needs no intent: return an empty intents array
5. For each selected intent, provide a 2-3 sentence action plan describing what will be done
`;

/** JSON schema of the router's output, requested via `responseSchema`. */
export const INTENT_ROUTING_SCHEMA = {
	name: "intent_routing",
	schema: {
		type: "object",
		properties: {
			intents: {
				type: "array",
				items: {
					type: "object",
					properties: {
						intentName: { type: "string" },
						actionPlan: { type: "string" },
					},
					required: ["intentName", "actionPlan"],
					additionalProperties: false,
				},
			},
			actionPlan: { type: "string" },
		},
		required: ["intents", "actionPlan"],
		additionalProperties: false,
	},
};

async function triggerPrompt(
	memoryModule: MemoryModule,
	mode: "single" | "multi",
	intentList: string,
) {
	const agentMemory = memoryModule?.getAgentMemory();
	const instructions =
		mode === "single"
			? (await agentMemory?.getSingleTriggerPrompt?.()) || DEFAULT_SINGLE
			: (await agentMemory?.getMultiTriggerPrompt?.()) || DEFAULT_MULTI;

	return `
Today is ${new Date().toLocaleDateString()}.

${instructions}

Output Format:
You MUST return the output in the following JSON format. Do not include any other text before or after the JSON:
{
  "intents": [
    {
      "intentName": "<intent_name from the list>",
      "actionPlan": "<2-3 sentence description of what will be done for this intent>"
    }
  ],
  "actionPlan": "<2-3 sentence description of what will be done when no intent matches>"
}

Available intent list:
${intentList}
`;
}

export default triggerPrompt;

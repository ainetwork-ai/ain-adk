import type { MemoryModule, ModelModule } from "@/modules";
import {
	type IntentTriggerResult,
	MessageRole,
	type ThreadObject,
	type TriggeredIntent,
} from "@/types/memory";
import { loggers } from "@/utils/logger";
import { toModelHistory } from "@/utils/model-context";
import triggerPrompt, { INTENT_ROUTING_SCHEMA } from "../prompts/trigger";

/**
 * Check if multi-intent is disabled via environment variable.
 */
function isMultiIntentDisabled(): boolean {
	const value = process.env.DISABLE_MULTI_INTENTS;
	return value === "true" || value === "1";
}

const asString = (value: unknown): string | undefined =>
	typeof value === "string" ? value : undefined;

/**
 * Routes a user question to the registered intents with one structured-output
 * model call. Single mode keeps only the first match.
 */
export class IntentTriggerService {
	constructor(
		private readonly modelModule: ModelModule,
		private readonly memoryModule: MemoryModule,
		private readonly mode?: "single" | "multi",
	) {}

	/**
	 * @param query - The user's input query
	 * @param thread - The thread history
	 * @param signal - Aborts the routing model call
	 * @returns matched intents, each carrying the original query as subquery
	 */
	public async intentTriggering(
		query: string,
		thread: ThreadObject | undefined,
		signal?: AbortSignal,
	): Promise<IntentTriggerResult> {
		const fallback = { intents: [{ subquery: query }] };
		const mode = this.mode ?? (isMultiIntentDisabled() ? "single" : "multi");
		const intentMemory = this.memoryModule.getIntentMemory();
		if (!intentMemory) return fallback;

		const intents = await intentMemory.listIntents();
		if (intents.length === 0) {
			loggers.intentStream.warn("No intent found");
			return fallback;
		}

		const intentList = intents
			.map((intent) => `- ${intent.name}: ${intent.description}`)
			.join("\n");

		// No turn: attached-document bodies never reach routing.
		const threadMessages = toModelHistory(thread)
			.map(({ role, text }) => {
				const label =
					role === MessageRole.USER
						? "User"
						: role === MessageRole.MODEL
							? "Assistant"
							: "System";
				return `${label}: """${text}"""`;
			})
			.join("\n");

		const triggerMessage = `
${
	threadMessages !== ""
		? `
The following is the conversation history with the user:
${threadMessages}

`
		: ""
}
Last user question: "${query}"

Based on the above conversation history, analyze the last user question and identify the relevant intents.
`;

		const modelInstance = this.modelModule.getModel();
		const messages = modelInstance.generateMessages({
			query: triggerMessage,
			systemPrompt: await triggerPrompt(this.memoryModule, mode, intentList),
		});
		const response = await modelInstance.fetch(messages, {
			...this.modelModule.getModelOptions(),
			responseSchema: INTENT_ROUTING_SCHEMA,
			signal,
		});
		if (!response.content) {
			loggers.intent.warn("Cannot extract intent from query");
			return fallback;
		}

		let parsed: { intents?: unknown; actionPlan?: unknown };
		try {
			parsed = JSON.parse(response.content);
		} catch (error: unknown) {
			loggers.intent.warn("Failed to parse intent routing output", {
				error,
				content: response.content,
			});
			return fallback;
		}
		if (
			!parsed ||
			typeof parsed !== "object" ||
			!Array.isArray(parsed.intents)
		) {
			loggers.intent.warn("Intent routing output has the wrong shape", {
				content: response.content,
			});
			return fallback;
		}

		const triggered: TriggeredIntent[] = [];
		for (const item of parsed.intents) {
			if (!item || typeof item !== "object") continue;
			const intentName = asString(item.intentName);
			const actionPlan = asString(item.actionPlan);
			if (!intentName) continue;
			const intent = await intentMemory.getIntentByName(intentName);
			if (!intent) {
				loggers.intent.warn("Router returned an unknown intent", {
					intentName,
				});
				continue;
			}
			if (triggered.some((t) => t.intent?.id === intent.id)) continue;
			triggered.push({ subquery: query, intent, actionPlan });
		}

		if (triggered.length === 0) {
			return {
				intents: [{ subquery: query, actionPlan: asString(parsed.actionPlan) }],
			};
		}
		loggers.intent.info("Intent triggering result", {
			intentCount: triggered.length,
		});
		return { intents: mode === "single" ? triggered.slice(0, 1) : triggered };
	}
}

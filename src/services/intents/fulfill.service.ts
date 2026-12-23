import { getManifest } from "@/config/manifest";
import type { MemoryModule, ModelModule } from "@/modules";
import type { OnIntentFallback, OnIntentFulfill } from "@/types/agent";
import {
	type FulfillmentResult,
	type Intent,
	MessageRole,
	type ThreadObject,
	type TriggeredIntent,
} from "@/types/memory";
import type { TurnContext } from "@/types/model-context";
import type { StreamEvent } from "@/types/stream";
import { loggers } from "@/utils/logger";
import { toModelHistory } from "@/utils/model-context";
import {
	appendTextMessageToThread,
	createTextMessage,
} from "@/utils/thread-messages";
import { sanitizeThinkingData } from "@/utils/tool-args";
import { PIIFilterMode, type PIIService } from "../pii.service";
import fulfillPrompt from "../prompts/fulfill";
import toolSelectPrompt from "../prompts/tool-select";
import type { ToolCallingService } from "../tool-calling.service";
import type { WorkflowExecutionService } from "../workflow-execution.service";
import { AggregateService } from "./aggregate.service";

export class IntentFulfillService {
	private modelModule: ModelModule;
	private memoryModule: MemoryModule;
	private onIntentFallback?: OnIntentFallback;
	private onIntentFulfill?: OnIntentFulfill;
	private aggregateService: AggregateService;
	private piiService?: PIIService;
	private toolCallingService: ToolCallingService;
	private workflowExecutionService?: WorkflowExecutionService;

	constructor(
		modelModule: ModelModule,
		memoryModule: MemoryModule,
		toolCallingService: ToolCallingService,
		onIntentFallback?: OnIntentFallback,
		piiService?: PIIService,
		workflowExecutionService?: WorkflowExecutionService,
		onIntentFulfill?: OnIntentFulfill,
	) {
		this.modelModule = modelModule;
		this.memoryModule = memoryModule;
		this.toolCallingService = toolCallingService;
		this.onIntentFallback = onIntentFallback;
		this.onIntentFulfill = onIntentFulfill;
		this.aggregateService = new AggregateService(modelModule, memoryModule);
		this.piiService = piiService;
		this.workflowExecutionService = workflowExecutionService;
	}

	/**
	 * Fulfills the detected intent by generating a streaming response.
	 *
	 * Manages the complete inference loop including:
	 * - Loading prompts and conversation history
	 * - Collecting available tools from modules
	 * - Executing model inference with tool support
	 * - Processing tool calls iteratively until completion
	 * - Streaming results as Server-Sent Events
	 *
	 * @param query - The user's input query
	 * @param threadId - Thread identifier for context
	 * @param thread - Previous conversation history
	 * @param turn - This turn's attached documents and prior intent results
	 * @param intent - Optional detected intent with custom prompt
	 * @returns AsyncGenerator yielding StreamEvent objects
	 */
	private async *intentFulfilling(
		query: string,
		thread: ThreadObject,
		turn: TurnContext,
		intent?: Intent,
	): AsyncGenerator<StreamEvent> {
		const prompt = await fulfillPrompt(this.memoryModule, intent);

		const modelInstance = this.modelModule.getModel();
		const messages = modelInstance.generateMessages({
			query,
			history: toModelHistory(thread, turn),
			systemPrompt: prompt.trim(),
		});

		loggers.intent.debug("Intent fulfillment start", {
			threadId: thread.threadId,
			messages,
		});

		const toolPrompt = await toolSelectPrompt(this.memoryModule);
		const tools = await this.toolCallingService.getTools({
			toolPrompt,
			mode: "all",
		});
		const stream = this.toolCallingService.run({
			messages,
			tools,
			query,
			thread,
			toolChoice: intent?.toolChoice === "required" ? "required" : "auto",
		});

		let result = await stream.next();
		while (!result.done) {
			yield result.value;
			result = await stream.next();
		}

		loggers.intent.debug("Intent fulfillment completed", {
			threadId: thread.threadId,
			toolCallsExecuted: result.value.toolCallsExecuted,
			intentName: intent?.name,
		});
	}

	/**
	 * Returns the appropriate stream for a triggered intent.
	 * Uses fallback handler if no intent matched and fallback is configured.
	 */
	private getIntentStream(
		triggeredIntent: TriggeredIntent,
		thread: ThreadObject,
		turn: TurnContext,
	): AsyncGenerator<StreamEvent> | undefined {
		const { subquery = "", intent } = triggeredIntent;

		if (intent && this.onIntentFulfill) {
			const stream = this.onIntentFulfill(
				this.hookContext(triggeredIntent, thread, turn),
			);
			if (stream !== undefined) return stream;
		}

		if (!intent && this.onIntentFallback) {
			loggers.intent.info("No intent matched, calling fallback handler");
			const fallbackStream = this.onIntentFallback(
				this.hookContext(triggeredIntent, thread, turn),
			);
			if (fallbackStream !== undefined) {
				return fallbackStream;
			}
		}

		if (intent?.workflowId && this.workflowExecutionService) {
			return this.intentWorkflowFulfilling(triggeredIntent, thread, turn);
		}

		return this.intentFulfilling(subquery, thread, turn, intent);
	}

	/**
	 * Context handed to host hooks. Hosts read `thread.messages`, so the
	 * attached documents ride along as a trailing USER message on a copy;
	 * the stored thread is never touched.
	 */
	private hookContext(
		triggeredIntent: TriggeredIntent,
		thread: ThreadObject,
		turn: TurnContext,
	) {
		return {
			triggeredIntent,
			thread: turn.attachedDocuments
				? {
						...thread,
						messages: [
							...thread.messages,
							createTextMessage(MessageRole.USER, turn.attachedDocuments),
						],
					}
				: thread,
			history: toModelHistory(thread, turn),
		};
	}

	/**
	 * Fulfills an intent by running its mapped workflow. If the workflow
	 * fails before producing any event (unknown id, missing definition),
	 * falls back to the prompt-based fulfillment path so a stale mapping
	 * never disables the intent. Failures after streaming started are
	 * rethrown to avoid duplicating a partial response.
	 */
	private async *intentWorkflowFulfilling(
		triggeredIntent: TriggeredIntent,
		thread: ThreadObject,
		turn: TurnContext,
	): AsyncGenerator<StreamEvent> {
		const { subquery = "", intent } = triggeredIntent;
		const workflowId = intent?.workflowId;
		if (!workflowId || !this.workflowExecutionService) {
			yield* this.intentFulfilling(subquery, thread, turn, intent);
			return;
		}

		loggers.intent.info("Fulfilling intent via mapped workflow", {
			intentName: intent?.name,
			workflowId,
		});

		let yielded = false;
		try {
			const stream = this.workflowExecutionService.executeIntentWorkflowStream(
				workflowId,
				thread,
				subquery,
			);
			for await (const event of stream) {
				yielded = true;
				yield event;
			}
			return;
		} catch (error) {
			if (yielded) {
				throw error;
			}
			loggers.intent.warn(
				"Intent workflow unavailable, falling back to prompt fulfillment",
				{ intentName: intent?.name, workflowId, error },
			);
		}

		yield* this.intentFulfilling(subquery, thread, turn, intent);
	}

	/**
	 * Processes all triggered intents and generates a unified response.
	 *
	 * Workflow:
	 * 1. Process each intent sequentially, collecting results
	 * 2. Yield thinking_process events for progress visibility
	 * 3. Use AggregateService to unify results if needsAggregation is true
	 * 4. Stream the final (possibly aggregated) response
	 *
	 * @param intents - Array of triggered intents to process
	 * @param thread - The thread history
	 * @param originalQuery - The user's original query (for aggregate context)
	 * @param needsAggregation - Whether the results need to be aggregated
	 * @param turn - This turn's attached documents and prior intent results
	 * @returns AsyncGenerator yielding StreamEvent objects
	 */
	public async *intentFulfill(
		intents: Array<TriggeredIntent>,
		thread: ThreadObject,
		originalQuery: string,
		needsAggregation: boolean,
		turn: TurnContext,
	): AsyncGenerator<StreamEvent> {
		const streamStartTime = Date.now();
		loggers.intentStream.info("Stream session started", {
			threadId: thread.threadId,
			intentCount: intents.length,
			needsAggregation,
			startTime: new Date(streamStartTime).toISOString(),
		});

		let finalResponseText = "";
		let collectionName: string | undefined;

		if (intents.length <= 1) {
			// Single intent: stream response directly
			const triggeredIntent = intents[0];
			if (!triggeredIntent) {
				return;
			}

			const { subquery = "", intent, actionPlan } = triggeredIntent;
			loggers.intent.info(
				`Process single intent: ${subquery}, ${intent?.name}`,
			);
			loggers.intent.info(`Action plan: ${actionPlan}`);

			const intentThinking = this.buildIntentThinkingData(triggeredIntent);
			if (intentThinking) {
				yield { event: "thinking_process", data: intentThinking };
			}

			// Get the stream for this intent
			const stream = this.getIntentStream(triggeredIntent, thread, turn);
			if (!stream) {
				return;
			}

			// Stream response directly
			for await (const event of stream) {
				if (event.event === "text_chunk" && event.data.delta) {
					finalResponseText += event.data.delta;
				} else if (event.event === "collection_name") {
					collectionName = event.data.name;
				}
				yield event;
			}
		} else if (!needsAggregation) {
			// Multiple intents but no aggregation needed: collect intermediate results, stream only last
			for (let i = 0; i < intents.length; i++) {
				const triggeredIntent = intents[i];
				const { subquery = "", intent, actionPlan } = triggeredIntent;
				loggers.intent.info(`Process query: ${subquery}, ${intent?.name}`);
				loggers.intent.info(`Action plan: ${actionPlan}`);

				const isLastIntent = i === intents.length - 1;

				const intentThinking = this.buildIntentThinkingData(triggeredIntent);
				if (intentThinking) {
					yield { event: "thinking_process", data: intentThinking };
				}

				// Get the stream for this intent
				const stream = this.getIntentStream(triggeredIntent, thread, turn);
				if (!stream) {
					continue;
				}

				if (isLastIntent) {
					// Stream last intent response directly
					for await (const event of stream) {
						if (event.event === "text_chunk" && event.data.delta) {
							finalResponseText += event.data.delta;
						} else if (event.event === "collection_name") {
							collectionName = event.data.name;
						}
						yield event;
					}
				} else {
					// Collect intermediate results without streaming text_chunk
					let responseText = "";
					for await (const event of stream) {
						if (event.event === "text_chunk" && event.data.delta) {
							responseText += event.data.delta;
						} else if (event.event === "collection_name") {
							collectionName = event.data.name;
						} else if (event.event === "thinking_process") {
							// Tool execution thinking_process events are yielded immediately
							yield event;
						}
					}
					// Intermediate result becomes context for the next intent
					turn.priorResults.push(responseText);
				}
			}
		} else {
			// Multi-intent mode with aggregation: collect all results then aggregate
			const fulfillmentResults: FulfillmentResult[] = [];

			for (let i = 0; i < intents.length; i++) {
				const triggeredIntent = intents[i];
				const { subquery = "", intent, actionPlan } = triggeredIntent;
				loggers.intent.info(`Process query: ${subquery}, ${intent?.name}`);
				loggers.intent.info(`Action plan: ${actionPlan}`);

				// Previous result becomes context for inference (not stored in memory)
				if (fulfillmentResults.length > 0) {
					const lastResult = fulfillmentResults[fulfillmentResults.length - 1];
					turn.priorResults.push(lastResult.response);
				}

				const intentThinking = this.buildIntentThinkingData(triggeredIntent);
				if (intentThinking) {
					yield { event: "thinking_process", data: intentThinking };
				}

				// Get the stream for this intent
				const stream = this.getIntentStream(triggeredIntent, thread, turn);
				if (!stream) {
					continue;
				}

				// Collect response text (don't yield text_chunk yet)
				let responseText = "";
				for await (const event of stream) {
					if (event.event === "text_chunk" && event.data.delta) {
						responseText += event.data.delta;
					} else if (event.event === "collection_name") {
						collectionName = event.data.name;
					} else if (event.event === "thinking_process") {
						// Tool execution thinking_process events are yielded immediately
						yield event;
					}
				}

				fulfillmentResults.push({
					subquery,
					intent,
					actionPlan,
					response: responseText,
				});
			}

			// Aggregate step: generate unified response
			const aggregateStream = this.aggregateService.aggregate(
				originalQuery,
				fulfillmentResults,
			);

			for await (const event of aggregateStream) {
				if (event.event === "text_chunk" && event.data.delta) {
					finalResponseText += event.data.delta;
				}
				yield event;
			}
		}

		// PII filtering on output before saving to memory (mask mode only)
		if (this.piiService?.getMode() === PIIFilterMode.MASK) {
			finalResponseText = await this.piiService.filterText(finalResponseText);
		}

		// Save final response to memory
		try {
			await appendTextMessageToThread(
				this.memoryModule,
				thread,
				MessageRole.MODEL,
				finalResponseText,
				collectionName ? { collectionName } : undefined,
			);
		} catch (error) {
			loggers.intentStream.error("Error adding message to thread", error);
		}

		const streamEndTime = Date.now();
		const streamDuration = streamEndTime - streamStartTime;

		loggers.intentStream.info("Stream session completed", {
			threadId: thread.threadId,
			duration: `${streamDuration}ms`,
			endTime: new Date(streamEndTime).toISOString(),
		});
	}

	private buildIntentThinkingData(
		triggeredIntent: TriggeredIntent,
	): Extract<StreamEvent, { event: "thinking_process" }>["data"] | null {
		const { intent, actionPlan } = triggeredIntent;
		if (!intent && !actionPlan) {
			return null;
		}
		return sanitizeThinkingData({
			title: `[${getManifest().name}] ${intent?.name || "intent"}`,
			description: actionPlan || "",
		});
	}
}

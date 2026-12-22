import { randomUUID } from "node:crypto";
import { getManifest } from "@/config/manifest";
import type { MemoryModule, ModelModule } from "@/modules";
import type { OnIntentFallback, OnIntentFulfill } from "@/types/agent";
import type { ArtifactContentResolver } from "@/types/artifact";
import {
	type ArtifactContentPart,
	type CanonicalMessageObject,
	type FulfillmentResult,
	type Intent,
	MessageRole,
	type ThreadObject,
	type TriggeredIntent,
} from "@/types/memory";
import type { StreamEvent } from "@/types/stream";
import { loggers } from "@/utils/logger";
import {
	createModelInputMessage,
	createTextMessage,
	extractTextContent,
} from "@/utils/message";
import { sanitizeThinkingData } from "@/utils/tool-args";
import { PIIFilterMode, type PIIService } from "../pii.service";
import fulfillPrompt from "../prompts/fulfill";
import toolSelectPrompt from "../prompts/tool-select";
import type { ToolCallingService } from "../tool-calling.service";
import type { WorkflowExecutionService } from "../workflow-execution.service";
import { AggregateService } from "./aggregate.service";

type FinalStreamState = {
	finalMessageId: string;
	finalResponseText: string;
	collectionName?: string;
	finalMessageStarted: boolean;
	/** Tool-generated artifact references, persisted into the final message. */
	artifactParts: ArtifactContentPart[];
};

/** Subqueries may carry whole attached files; never log them in full. */
const LOG_TEXT_MAX_CHARS = 200;
function clip(text: string): string {
	return text.length > LOG_TEXT_MAX_CHARS
		? `${text.slice(0, LOG_TEXT_MAX_CHARS)}…(${text.length}자)`
		: text;
}

function collectArtifactPart(
	state: FinalStreamState,
	part: ArtifactContentPart,
): void {
	if (state.artifactParts.some((p) => p.artifactId === part.artifactId)) {
		return;
	}
	state.artifactParts.push(part);
}

function createFulfillmentResult(params: {
	subquery: string;
	intent?: Intent;
	actionPlan?: string;
	responseMessage: CanonicalMessageObject;
}): FulfillmentResult {
	return {
		subquery: params.subquery,
		intent: params.intent,
		actionPlan: params.actionPlan,
		responseMessage: params.responseMessage,
		response: extractTextContent(params.responseMessage),
	};
}

/**
 * Model input for one subquery of a multi-intent query: the subquery text
 * plus the original input's artifact parts. Undefined without artifacts.
 */
// ponytail: every subquery receives every attached artifact; route artifacts per subquery if token cost matters
function createSubqueryModelInput(
	input: CanonicalMessageObject | undefined,
	subquery: string,
): CanonicalMessageObject | undefined {
	const artifactParts = input?.parts.filter((part) => part.kind === "artifact");
	if (!input || !artifactParts?.length) {
		return undefined;
	}
	return {
		...input,
		parts: [{ kind: "text", text: subquery }, ...artifactParts],
	};
}

function createEphemeralModelContextMessage(
	message: CanonicalMessageObject,
): CanonicalMessageObject {
	return {
		...message,
		messageId: randomUUID(),
		timestamp: Date.now(),
		metadata: {
			...message.metadata,
			isThinking: true,
		},
		parts: message.parts.map((part) => ({ ...part })),
	};
}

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

	private async *intentFulfilling(
		query: string,
		thread: ThreadObject,
		intent?: Intent,
		input?: CanonicalMessageObject,
		resolveArtifactContent?: ArtifactContentResolver,
	): AsyncGenerator<StreamEvent, void, undefined> {
		const prompt = await fulfillPrompt(this.memoryModule, intent);

		const modelInstance = this.modelModule.getModel();
		const messages = await modelInstance.generateMessages({
			query,
			input: input ?? createModelInputMessage({ text: query }),
			thread,
			systemPrompt: prompt.trim(),
			resolveArtifactContent,
		});

		// Count only: messages may carry native artifact bytes.
		loggers.intent.debug("Intent fulfillment start", {
			threadId: thread.threadId,
			messageCount: messages.length,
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
			// Same gate as native input: bytes leave this agent only when the
			// request may use them unfiltered (resolver is withheld under PII).
			attachments: resolveArtifactContent
				? input?.parts.filter(
						(part): part is ArtifactContentPart => part.kind === "artifact",
					)
				: undefined,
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
		input?: CanonicalMessageObject,
		resolveArtifactContent?: ArtifactContentResolver,
	): AsyncGenerator<StreamEvent> | undefined {
		const { subquery = "", intent } = triggeredIntent;

		if (intent && this.onIntentFulfill) {
			const stream = this.onIntentFulfill({ triggeredIntent, thread });
			if (stream !== undefined) return stream;
		}

		if (!intent && this.onIntentFallback) {
			loggers.intent.info("No intent matched, calling fallback handler");
			const fallbackStream = this.onIntentFallback({
				triggeredIntent,
				thread,
			});
			if (fallbackStream !== undefined) {
				return fallbackStream;
			}
		}

		if (intent?.workflowId && this.workflowExecutionService) {
			return this.intentWorkflowFulfilling(triggeredIntent, thread);
		}

		return this.intentFulfilling(
			subquery,
			thread,
			intent,
			input,
			resolveArtifactContent,
		);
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
	): AsyncGenerator<StreamEvent> {
		const { subquery = "", intent } = triggeredIntent;
		const workflowId = intent?.workflowId;
		if (!workflowId || !this.workflowExecutionService) {
			yield* this.intentFulfilling(subquery, thread, intent);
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

		yield* this.intentFulfilling(subquery, thread, intent);
	}

	/**
	 * Processes all triggered intents and generates a unified response.
	 *
	 * Routes to one of three strategies based on intent count and aggregation flag,
	 * then handles the common epilogue (PII masking, persistence, message_complete).
	 */
	public async *intentFulfill(
		intents: Array<TriggeredIntent>,
		thread: ThreadObject,
		originalQuery: string,
		needsAggregation: boolean,
		input?: CanonicalMessageObject,
		resolveArtifactContent?: ArtifactContentResolver,
	): AsyncGenerator<
		StreamEvent,
		CanonicalMessageObject | undefined,
		undefined
	> {
		const streamStartTime = Date.now();
		loggers.intentStream.info("Stream session started", {
			threadId: thread.threadId,
			intentCount: intents.length,
			needsAggregation,
			startTime: new Date(streamStartTime).toISOString(),
		});

		const state: FinalStreamState = {
			finalMessageId: randomUUID(),
			finalResponseText: "",
			collectionName: undefined,
			finalMessageStarted: false,
			artifactParts: [],
		};

		if (intents.length <= 1) {
			const triggeredIntent = intents[0];
			if (!triggeredIntent) {
				return;
			}
			yield* this.fulfillSingleIntent(
				triggeredIntent,
				thread,
				input,
				state,
				resolveArtifactContent,
			);
		} else if (!needsAggregation) {
			yield* this.fulfillSequential(
				intents,
				thread,
				state,
				input,
				resolveArtifactContent,
			);
		} else {
			yield* this.fulfillWithAggregation(
				intents,
				thread,
				originalQuery,
				state,
				input,
				resolveArtifactContent,
			);
		}

		// PII filtering on output before saving to memory (mask mode only)
		if (this.piiService?.getMode() === PIIFilterMode.MASK) {
			state.finalResponseText = await this.piiService.filterText(
				state.finalResponseText,
			);
		}

		const finalMessage = createTextMessage({
			messageId: state.finalMessageId,
			role: MessageRole.MODEL,
			timestamp: Date.now(),
			text: state.finalResponseText,
			metadata: state.collectionName
				? { collectionName: state.collectionName }
				: undefined,
		});
		// Tool-generated artifacts must survive beyond the live stream: keep
		// their references on the persisted message so thread reloads,
		// non-stream /query responses, and A2A artifact-updates all see them.
		finalMessage.parts.push(...state.artifactParts);

		try {
			const threadMemory = this.memoryModule.getThreadMemory();
			thread.messages.push(finalMessage);
			await threadMemory?.addMessagesToThread(thread.userId, thread.threadId, [
				finalMessage,
			]);
		} catch (error) {
			loggers.intentStream.error("Error adding message to thread", error);
		}

		const streamEndTime = Date.now();
		loggers.intentStream.info("Stream session completed", {
			threadId: thread.threadId,
			duration: `${streamEndTime - streamStartTime}ms`,
			endTime: new Date(streamEndTime).toISOString(),
		});

		if (!state.finalMessageStarted) {
			yield {
				event: "message_start",
				data: {
					messageId: state.finalMessageId,
					role: MessageRole.MODEL,
				},
			};
		}
		yield {
			event: "message_complete",
			data: { message: finalMessage },
		};

		return finalMessage;
	}

	private async *fulfillSingleIntent(
		triggeredIntent: TriggeredIntent,
		thread: ThreadObject,
		input: CanonicalMessageObject | undefined,
		state: FinalStreamState,
		resolveArtifactContent?: ArtifactContentResolver,
	): AsyncGenerator<StreamEvent, void> {
		const { subquery = "", intent, actionPlan } = triggeredIntent;
		loggers.intent.info(
			`Process single intent: ${clip(subquery)}, ${intent?.name}`,
		);
		loggers.intent.info(`Action plan: ${clip(String(actionPlan))}`);

		const intentThinking = this.buildIntentThinkingData(triggeredIntent);
		if (intentThinking) {
			yield { event: "thinking_process", data: intentThinking };
		}

		const stream = this.getIntentStream(
			triggeredIntent,
			thread,
			input,
			resolveArtifactContent,
		);
		if (!stream) {
			return;
		}
		yield* this.consumeFinalStream(stream, state);
	}

	private async *fulfillSequential(
		intents: Array<TriggeredIntent>,
		thread: ThreadObject,
		state: FinalStreamState,
		input?: CanonicalMessageObject,
		resolveArtifactContent?: ArtifactContentResolver,
	): AsyncGenerator<StreamEvent, void> {
		for (let i = 0; i < intents.length; i++) {
			const triggeredIntent = intents[i];
			const { subquery = "", intent, actionPlan } = triggeredIntent;
			loggers.intent.info(`Process query: ${clip(subquery)}, ${intent?.name}`);
			loggers.intent.info(`Action plan: ${clip(String(actionPlan))}`);

			const intentThinking = this.buildIntentThinkingData(triggeredIntent);
			if (intentThinking) {
				yield { event: "thinking_process", data: intentThinking };
			}

			const stream = this.getIntentStream(
				triggeredIntent,
				thread,
				createSubqueryModelInput(input, subquery),
				resolveArtifactContent,
			);
			if (!stream) {
				continue;
			}

			const isLastIntent = i === intents.length - 1;
			if (isLastIntent) {
				yield* this.consumeFinalStream(stream, state);
			} else {
				const responseText = yield* this.consumeIntermediateStream(
					stream,
					state,
				);
				const responseMessage = createTextMessage({
					messageId: randomUUID(),
					role: MessageRole.MODEL,
					timestamp: Date.now(),
					text: responseText,
				});
				thread.messages.push(
					createEphemeralModelContextMessage(responseMessage),
				);
			}
		}
	}

	private async *fulfillWithAggregation(
		intents: Array<TriggeredIntent>,
		thread: ThreadObject,
		originalQuery: string,
		state: FinalStreamState,
		input?: CanonicalMessageObject,
		resolveArtifactContent?: ArtifactContentResolver,
	): AsyncGenerator<StreamEvent, void> {
		const fulfillmentResults: FulfillmentResult[] = [];

		for (const triggeredIntent of intents) {
			const { subquery = "", intent, actionPlan } = triggeredIntent;
			loggers.intent.info(`Process query: ${clip(subquery)}, ${intent?.name}`);
			loggers.intent.info(`Action plan: ${clip(String(actionPlan))}`);

			// Inject previous result into thread context so the next intent can build on it
			const lastResult = fulfillmentResults[fulfillmentResults.length - 1];
			if (lastResult?.responseMessage) {
				thread.messages.push(
					createEphemeralModelContextMessage(lastResult.responseMessage),
				);
			}

			const intentThinking = this.buildIntentThinkingData(triggeredIntent);
			if (intentThinking) {
				yield { event: "thinking_process", data: intentThinking };
			}

			const stream = this.getIntentStream(
				triggeredIntent,
				thread,
				createSubqueryModelInput(input, subquery),
				resolveArtifactContent,
			);
			if (!stream) {
				continue;
			}

			const responseText = yield* this.consumeIntermediateStream(stream, state);
			const responseMessage = createTextMessage({
				messageId: randomUUID(),
				role: MessageRole.MODEL,
				timestamp: Date.now(),
				text: responseText,
			});
			fulfillmentResults.push(
				createFulfillmentResult({
					subquery,
					intent,
					actionPlan,
					responseMessage,
				}),
			);
		}

		const aggregateStream = this.aggregateService.aggregate(
			originalQuery,
			fulfillmentResults,
		);
		yield* this.consumeFinalStream(aggregateStream, state);
	}

	/**
	 * Consumes a stream destined for the final user-facing response.
	 * Accumulates text + collection name into state, and re-emits each event
	 * with the canonical message_start / part_delta wrappers prepended.
	 */
	private async *consumeFinalStream(
		stream: AsyncIterable<StreamEvent>,
		state: FinalStreamState,
	): AsyncGenerator<StreamEvent, void> {
		for await (const event of stream) {
			if (event.event === "text_chunk" && event.data.delta) {
				state.finalResponseText += event.data.delta;
			} else if (event.event === "collection_name") {
				state.collectionName = event.data.name;
			} else if (event.event === "artifact_ready") {
				collectArtifactPart(state, event.data);
			}
			yield* this.emitFinalResponseEvent(event, state);
		}
	}

	/**
	 * Consumes a stream whose text is collected for later aggregation/context,
	 * not streamed to the client. Only thinking_process events pass through;
	 * text deltas are buffered into the returned string.
	 */
	private async *consumeIntermediateStream(
		stream: AsyncIterable<StreamEvent>,
		state: FinalStreamState,
	): AsyncGenerator<StreamEvent, string> {
		let responseText = "";
		for await (const event of stream) {
			if (event.event === "text_chunk" && event.data.delta) {
				responseText += event.data.delta;
			} else if (event.event === "collection_name") {
				state.collectionName = event.data.name;
			} else if (event.event === "thinking_process") {
				yield event;
			} else if (event.event === "artifact_ready") {
				// Artifacts from intermediate intents still belong to the final
				// response: forward them live and keep them for persistence.
				collectArtifactPart(state, event.data);
				yield event;
			}
		}
		return responseText;
	}

	private *emitFinalResponseEvent(
		event: StreamEvent,
		state: FinalStreamState,
	): Generator<StreamEvent> {
		if (event.event === "text_chunk" && event.data.delta) {
			if (!state.finalMessageStarted) {
				state.finalMessageStarted = true;
				yield {
					event: "message_start",
					data: {
						messageId: state.finalMessageId,
						role: MessageRole.MODEL,
					},
				};
			}
			yield {
				event: "part_delta",
				data: {
					messageId: state.finalMessageId,
					partIndex: 0,
					part: { kind: "text" },
					delta: event.data.delta,
				},
			};
		}
		// The outermost boundary owns message identity: inner producers (e.g. an
		// intent-mapped workflow) emit their own canonical lifecycle, which is
		// already re-wrapped above from text_chunk under finalMessageId.
		if (
			event.event === "message_start" ||
			event.event === "part_delta" ||
			event.event === "message_complete"
		) {
			return;
		}
		yield event;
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

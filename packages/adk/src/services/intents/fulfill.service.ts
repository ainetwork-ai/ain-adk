import { randomUUID } from "node:crypto";
import { getManifest } from "@/config/manifest";
import type { MemoryModule, ModelModule } from "@/modules";
import type {
	IntentFallbackContext,
	OnIntentFallback,
	OnIntentFulfill,
} from "@/types/agent";
import {
	type ArtifactContentPart,
	type CanonicalMessageObject,
	type Intent,
	MessageRole,
	type ThreadObject,
	type TriggeredIntent,
} from "@/types/memory";
import type { TurnContext } from "@/types/model-context";
import type { StreamEvent } from "@/types/stream";
import { loggers } from "@/utils/logger";
import { toModelHistory } from "@/utils/model-context";
import { createTextMessage } from "@/utils/thread-messages";
import { sanitizeThinkingData } from "@/utils/tool-args";
import { PIIFilterMode, type PIIService } from "../pii.service";
import fulfillPrompt from "../prompts/fulfill";
import toolSelectPrompt from "../prompts/tool-select";
import type { ToolCallingService } from "../tool-calling.service";
import type { WorkflowExecutionService } from "../workflow-execution.service";

/** Executor stream; a workflow returns false when it failed before its first event. */
type ExecutorStream = AsyncGenerator<StreamEvent, unknown>;

export class IntentFulfillService {
	private modelModule: ModelModule;
	private memoryModule: MemoryModule;
	private onIntentFallback?: OnIntentFallback;
	private onIntentFulfill?: OnIntentFulfill;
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
		this.piiService = piiService;
		this.workflowExecutionService = workflowExecutionService;
	}

	/**
	 * Processes the triggered intents and streams one response.
	 *
	 * 1. Emits a thinking_process per triggered intent (intent name + action plan).
	 * 2. Picks how to answer:
	 *    - no matched intent: the `onIntentFallback` stream, else a loop without intent prompts;
	 *    - one matched intent that is an executor: its stream is the response
	 *      (a workflow failing before its first event falls back to the loop);
	 *    - otherwise: executors run one after another in matched order (each
	 *      created right before it runs, so a hook's `history` holds the earlier
	 *      results), their text becomes `turn.priorResults`, their other events
	 *      pass through; then one loop over the prompt intents.
	 * 3. Saves the streamed text as one MODEL message (PII-masked in MASK mode),
	 *    with the references of the files the tools produced as artifact parts.
	 *    A run that was aborted, threw, or was closed by the consumer saves its
	 *    partial answer (if any) with `metadata.interrupted: true`; errors rethrow.
	 *
	 * The answer is also streamed as one canonical message: `message_start`,
	 * a `part_delta` per `text_chunk`, then `message_complete` with the saved
	 * message. This is the outermost boundary, so it owns the message identity:
	 * the canonical events of inner producers (a mapped workflow) are dropped.
	 *
	 * An "executor" is an intent answered by its own stream: `onIntentFulfill`
	 * returned one, or it maps to a workflow and the workflow service exists.
	 *
	 * @param intents - Triggered intents to process
	 * @param thread - The thread history
	 * @param originalQuery - The user's query, sent to the tool loop
	 * @param turn - This turn's input, attached documents and prior executor results
	 * @param signal - Passed to workflow executors and the tool loop
	 * @returns AsyncGenerator yielding StreamEvent objects; returns the saved message
	 */
	public async *intentFulfill(
		intents: Array<TriggeredIntent>,
		thread: ThreadObject,
		originalQuery: string,
		turn: TurnContext,
		signal?: AbortSignal,
	): AsyncGenerator<StreamEvent, CanonicalMessageObject | undefined> {
		const streamStartTime = Date.now();
		loggers.intentStream.info("Stream session started", {
			threadId: thread.threadId,
			intentCount: intents.length,
			startTime: new Date(streamStartTime).toISOString(),
		});

		for (const triggeredIntent of intents) {
			loggers.intent.info(
				`Process intent: ${triggeredIntent.intent?.name}, action plan: ${triggeredIntent.actionPlan}`,
			);
			const intentThinking = this.buildIntentThinkingData(triggeredIntent);
			if (intentThinking) {
				yield { event: "thinking_process", data: intentThinking };
			}
		}

		const messageId = randomUUID();
		let finalResponseText = "";
		let collectionName: string | undefined;
		// Tool-generated artifact references, saved on the final message.
		const artifactParts: ArtifactContentPart[] = [];
		let started = false;
		let completed = false;
		let saved: CanonicalMessageObject | undefined;
		try {
			for await (const event of this.respond(
				intents,
				thread,
				originalQuery,
				turn,
				signal,
			)) {
				if (
					event.event === "message_start" ||
					event.event === "part_delta" ||
					event.event === "message_complete"
				) {
					continue;
				}
				if (event.event === "text_chunk" && event.data.delta) {
					finalResponseText += event.data.delta;
					if (!started) {
						started = true;
						yield {
							event: "message_start",
							data: { messageId, role: MessageRole.MODEL },
						};
					}
					yield {
						event: "part_delta",
						data: {
							messageId,
							partIndex: 0,
							part: { kind: "text" },
							delta: event.data.delta,
						},
					};
				} else if (event.event === "collection_name") {
					collectionName = event.data.name;
				} else if (
					event.event === "artifact_ready" &&
					!artifactParts.some((p) => p.artifactId === event.data.artifactId)
				) {
					artifactParts.push(event.data);
				}
				yield event;
			}
			completed = !signal?.aborted;
		} finally {
			// Runs once on every path: completion, error, abort, consumer return().
			if (completed || finalResponseText || artifactParts.length > 0) {
				saved = await this.saveResponse(
					thread,
					messageId,
					finalResponseText,
					artifactParts,
					collectionName,
					!completed,
				);
			}
			const streamEndTime = Date.now();
			loggers.intentStream.info("Stream session completed", {
				threadId: thread.threadId,
				interrupted: !completed,
				duration: `${streamEndTime - streamStartTime}ms`,
				endTime: new Date(streamEndTime).toISOString(),
			});
		}

		if (!saved) return undefined;
		if (!started) {
			yield {
				event: "message_start",
				data: { messageId, role: MessageRole.MODEL },
			};
		}
		yield { event: "message_complete", data: { message: saved } };
		return saved;
	}

	/**
	 * Saves the response as one MODEL message (PII-masked in MASK mode) and
	 * returns it; undefined when masking failed. A storage failure is logged
	 * and the message is still returned.
	 */
	private async saveResponse(
		thread: ThreadObject,
		messageId: string,
		text: string,
		artifactParts: ArtifactContentPart[],
		collectionName: string | undefined,
		interrupted: boolean,
	): Promise<CanonicalMessageObject | undefined> {
		let message: CanonicalMessageObject | undefined;
		try {
			const content =
				this.piiService?.getMode() === PIIFilterMode.MASK
					? await this.piiService.filterText(text)
					: text;
			const metadata = {
				...(collectionName && { collectionName }),
				...(interrupted && { interrupted: true }),
			};
			message = createTextMessage(
				MessageRole.MODEL,
				content,
				Object.keys(metadata).length > 0 ? metadata : undefined,
				messageId,
			);
			// Kept on the saved message so thread reloads, non-stream /query
			// responses and A2A artifact-updates all see the files.
			message.parts.push(...artifactParts);
			thread.messages.push(message);
			await this.memoryModule
				.getThreadMemory()
				?.addMessagesToThread(thread.userId, thread.threadId, [message]);
		} catch (error) {
			loggers.intentStream.error("Error adding message to thread", error);
		}
		return message;
	}

	/**
	 * Chooses the executors / loop for this turn and streams their events.
	 * Checks the signal before each executor and before the loop: once aborted,
	 * nothing new starts.
	 */
	private async *respond(
		intents: TriggeredIntent[],
		thread: ThreadObject,
		query: string,
		turn: TurnContext,
		signal?: AbortSignal,
	): AsyncGenerator<StreamEvent> {
		const matched = intents.filter((t) => t.intent);
		if (signal?.aborted) return;

		if (matched.length === 0) {
			const fallback = this.onIntentFallback?.(
				this.hookContext(
					intents[0] ?? { subquery: query },
					thread,
					turn,
					signal,
				),
			);
			if (fallback) {
				loggers.intent.info("No intent matched, using fallback handler");
				yield* fallback;
				return;
			}
			yield* this.toolLoop(query, thread, turn, [], signal);
			return;
		}

		if (matched.length === 1) {
			const stream = this.executorStream(matched[0], thread, turn, signal);
			if (stream && (yield* stream) !== false) return;
			if (signal?.aborted) return;
			yield* this.toolLoop(
				query,
				thread,
				turn,
				[matched[0].intent as Intent],
				signal,
			);
			return;
		}

		// One after another: two executors may call the same A2A agent on this
		// thread. Each hook is called right before its executor runs, so its
		// `history` holds the earlier executors' results.
		const promptIntents: Intent[] = [];
		for (const triggeredIntent of matched) {
			if (signal?.aborted) return;
			const stream = this.executorStream(triggeredIntent, thread, turn, signal);
			const { text, completed } = stream
				? yield* this.withheldText(stream)
				: { text: "", completed: false }; // not an executor: a prompt intent
			if (!completed) promptIntents.push(triggeredIntent.intent as Intent);
			else if (text) turn.priorResults.push(text);
		}
		if (signal?.aborted) return;
		yield* this.toolLoop(query, thread, turn, promptIntents, signal);
	}

	/**
	 * Passes an executor's non-text events through and withholds its text,
	 * returned at the end. `completed: false` marks a workflow that failed
	 * before its first event.
	 */
	private async *withheldText(
		stream: ExecutorStream,
	): AsyncGenerator<StreamEvent, { text: string; completed: boolean }> {
		let text = "";
		try {
			let result = await stream.next();
			while (!result.done) {
				const event = result.value;
				if (event.event === "text_chunk") {
					text += event.data.delta ?? "";
				} else {
					yield event;
				}
				result = await stream.next();
			}
			return { text, completed: result.value !== false };
		} finally {
			await stream.return?.(undefined);
		}
	}

	/**
	 * Returns the stream of an executor intent, or undefined for a prompt intent.
	 * The `onIntentFulfill` hook takes precedence over a mapped workflow.
	 */
	private executorStream(
		triggeredIntent: TriggeredIntent,
		thread: ThreadObject,
		turn: TurnContext,
		signal?: AbortSignal,
	): ExecutorStream | undefined {
		const hooked = this.onIntentFulfill?.(
			this.hookContext(triggeredIntent, thread, turn, signal),
		);
		if (hooked !== undefined) return hooked;

		const workflowId = triggeredIntent.intent?.workflowId;
		if (workflowId && this.workflowExecutionService) {
			return this.workflowStream(triggeredIntent, workflowId, thread, signal);
		}
		return undefined;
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
		signal?: AbortSignal,
	): IntentFallbackContext {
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
			signal,
		};
	}

	/**
	 * Runs an intent's mapped workflow. Returns false when the workflow fails
	 * before producing any event (unknown id, missing definition) so the caller
	 * answers that intent with the loop instead — a stale mapping never disables
	 * the intent. Failures after streaming started are rethrown to avoid
	 * duplicating a partial response.
	 */
	private async *workflowStream(
		triggeredIntent: TriggeredIntent,
		workflowId: string,
		thread: ThreadObject,
		signal?: AbortSignal,
	): AsyncGenerator<StreamEvent, boolean> {
		const { subquery = "", intent } = triggeredIntent;
		loggers.intent.info("Fulfilling intent via mapped workflow", {
			intentName: intent?.name,
			workflowId,
		});

		let yielded = false;
		try {
			const stream = (
				this.workflowExecutionService as WorkflowExecutionService
			).executeIntentWorkflowStream(workflowId, thread, subquery, signal);
			for await (const event of stream) {
				yielded = true;
				yield event;
			}
			return true;
		} catch (error) {
			if (yielded) {
				throw error;
			}
			loggers.intent.warn(
				"Intent workflow unavailable, falling back to prompt fulfillment",
				{ intentName: intent?.name, workflowId, error },
			);
			return false;
		}
	}

	/**
	 * The tool loop: one model conversation over the matched prompt intents.
	 * The system prompt carries one section per intent; the first model call
	 * is `required` if any of those intents requires a tool.
	 */
	private async *toolLoop(
		query: string,
		thread: ThreadObject,
		turn: TurnContext,
		intents: Intent[],
		signal?: AbortSignal,
	): AsyncGenerator<StreamEvent> {
		const prompt = await fulfillPrompt(
			this.memoryModule,
			intents,
			turn.priorResults.length > 0,
		);

		const modelInstance = this.modelModule.getModel();
		const messages = await modelInstance.generateMessages({
			query,
			input: turn.input,
			history: toModelHistory(thread, turn),
			systemPrompt: prompt.trim(),
			resolveArtifactContent: turn.resolveArtifactContent,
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
			toolChoice: intents.some((i) => i.toolChoice === "required")
				? "required"
				: "auto",
			// Same gate as native input: bytes leave this agent only when the
			// request may use them unfiltered (resolver is withheld under PII).
			attachments: turn.resolveArtifactContent
				? turn.input?.parts.filter(
						(part): part is ArtifactContentPart => part.kind === "artifact",
					)
				: undefined,
			signal,
		});

		const result = yield* stream;

		loggers.intent.debug("Intent fulfillment completed", {
			threadId: thread.threadId,
			toolCallsExecuted: result.toolCallsExecuted,
			intentNames: intents.map((i) => i.name),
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

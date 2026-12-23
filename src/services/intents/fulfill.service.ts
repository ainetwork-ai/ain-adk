import { getManifest } from "@/config/manifest";
import type { MemoryModule, ModelModule } from "@/modules";
import type {
	IntentFallbackContext,
	OnIntentFallback,
	OnIntentFulfill,
} from "@/types/agent";
import {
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

/** Executor stream; a workflow returns false when it failed before its first event. */
type ExecutorStream = AsyncGenerator<StreamEvent, unknown>;
type Executor = { triggeredIntent: TriggeredIntent; stream: ExecutorStream };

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
	 *    - otherwise: executors run first, their text becomes `turn.priorResults`,
	 *      their other events pass through; then one loop over the prompt intents.
	 * 3. Saves the streamed text as one MODEL message (PII-masked in MASK mode).
	 *
	 * An "executor" is an intent answered by its own stream: `onIntentFulfill`
	 * returned one, or it maps to a workflow and the workflow service exists.
	 *
	 * @param intents - Triggered intents to process
	 * @param thread - The thread history
	 * @param originalQuery - The user's query, sent to the tool loop
	 * @param turn - This turn's attached documents and prior executor results
	 * @param signal - Passed to workflow executors
	 * @returns AsyncGenerator yielding StreamEvent objects
	 */
	public async *intentFulfill(
		intents: Array<TriggeredIntent>,
		thread: ThreadObject,
		originalQuery: string,
		turn: TurnContext,
		signal?: AbortSignal,
	): AsyncGenerator<StreamEvent> {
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

		let finalResponseText = "";
		let collectionName: string | undefined;
		for await (const event of this.respond(
			intents,
			thread,
			originalQuery,
			turn,
			signal,
		)) {
			if (event.event === "text_chunk" && event.data.delta) {
				finalResponseText += event.data.delta;
			} else if (event.event === "collection_name") {
				collectionName = event.data.name;
			}
			yield event;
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
		loggers.intentStream.info("Stream session completed", {
			threadId: thread.threadId,
			duration: `${streamEndTime - streamStartTime}ms`,
			endTime: new Date(streamEndTime).toISOString(),
		});
	}

	/** Chooses the executors / loop for this turn and streams their events. */
	private async *respond(
		intents: TriggeredIntent[],
		thread: ThreadObject,
		query: string,
		turn: TurnContext,
		signal?: AbortSignal,
	): AsyncGenerator<StreamEvent> {
		const matched = intents.filter((t) => t.intent);

		if (matched.length === 0) {
			const fallback = this.onIntentFallback?.(
				this.hookContext(intents[0] ?? { subquery: query }, thread, turn),
			);
			if (fallback) {
				loggers.intent.info("No intent matched, using fallback handler");
				yield* fallback;
				return;
			}
			yield* this.toolLoop(query, thread, turn, []);
			return;
		}

		const executors = matched.map((triggeredIntent) => ({
			triggeredIntent,
			stream: this.executorStream(triggeredIntent, thread, turn, signal),
		}));
		const running = executors.filter(
			(e): e is Executor => e.stream !== undefined,
		);

		if (matched.length === 1 && running.length === 1) {
			const completed = yield* running[0].stream;
			if (completed !== false) return;
			yield* this.toolLoop(query, thread, turn, [matched[0].intent as Intent]);
			return;
		}

		const fellBack = new Set<TriggeredIntent>();
		if (running.length > 0) {
			for (const outcome of await this.runExecutors(running)) {
				if (!outcome.completed) {
					fellBack.add(outcome.triggeredIntent);
					continue;
				}
				turn.priorResults.push(outcome.text);
				yield* outcome.events;
			}
		}

		const promptIntents = executors
			.filter((e) => !e.stream || fellBack.has(e.triggeredIntent))
			.map((e) => e.triggeredIntent.intent as Intent);
		yield* this.toolLoop(query, thread, turn, promptIntents);
	}

	/**
	 * Runs executors together and buffers each one's events until all finish.
	 * Text is concatenated per executor; other events are kept in order.
	 * `completed: false` marks a workflow that failed before its first event.
	 */
	// ponytail: buffers until every executor finishes; swap for a streaming merge so events flow as they arrive.
	private async runExecutors(running: Executor[]) {
		return Promise.all(
			running.map(async ({ triggeredIntent, stream }) => {
				const events: StreamEvent[] = [];
				let text = "";
				let result = await stream.next();
				while (!result.done) {
					const event = result.value;
					if (event.event === "text_chunk") {
						text += event.data.delta ?? "";
					} else {
						events.push(event);
					}
					result = await stream.next();
				}
				return {
					triggeredIntent,
					events,
					text,
					completed: result.value !== false,
				};
			}),
		);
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
			this.hookContext(triggeredIntent, thread, turn),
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
	): AsyncGenerator<StreamEvent> {
		const prompt = await fulfillPrompt(this.memoryModule, intents);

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
			toolChoice: intents.some((i) => i.toolChoice === "required")
				? "required"
				: "auto",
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

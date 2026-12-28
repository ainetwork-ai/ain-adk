import { randomUUID } from "node:crypto";
import { StatusCodes } from "http-status-codes";
import type {
	MemoryModule,
	ModelFetchOptions,
	ModelModule,
} from "@/modules/index.js";
import { AinHttpError } from "@/types/agent.js";
import {
	MessageRole,
	type ThreadMetadata,
	type ThreadObject,
	ThreadType,
} from "@/types/memory.js";
import type { TurnContext } from "@/types/model-context";
import type { StreamEvent } from "@/types/stream";
import { renderAttachedDocuments } from "@/utils/attached-documents.js";
import { loggers } from "@/utils/logger.js";
import { updateRequestContext } from "@/utils/request-context.js";
import { persistTextMessage } from "@/utils/thread-messages.js";
import { sanitizeThinkingData } from "@/utils/tool-args.js";
import type { IntentFulfillService } from "./intents/fulfill.service";
import type { IntentTriggerService } from "./intents/trigger.service";
import { PIIFilterMode, type PIIService } from "./pii.service";
import generateTitlePrompt from "./prompts/generate-title";

/**
 * Service for processing user queries through the agent's AI pipeline.
 *
 * Orchestrates the query processing workflow including intent detection,
 * model inference, tool execution, and response generation. Manages
 * conversation context and coordinates between different modules.
 */
export class QueryService {
	private modelModule: ModelModule;
	private memoryModule: MemoryModule;
	private intentTriggerService: IntentTriggerService;
	private intentFulfillService: IntentFulfillService;
	private piiService?: PIIService;

	constructor(
		modelModule: ModelModule,
		memoryModule: MemoryModule,
		intentTriggerService: IntentTriggerService,
		intentFulfillService: IntentFulfillService,
		piiService?: PIIService,
	) {
		this.modelModule = modelModule;
		this.memoryModule = memoryModule;
		this.intentTriggerService = intentTriggerService;
		this.intentFulfillService = intentFulfillService;
		this.piiService = piiService;
	}

	public async addTextMessage(
		userId: string,
		threadId: string,
		role: MessageRole,
		content: string,
		metadata?: Record<string, unknown>,
	): Promise<void> {
		await persistTextMessage(
			this.memoryModule,
			userId,
			threadId,
			role,
			content,
			metadata,
		);
	}

	public async generateTitle(
		query: string,
		options?: ModelFetchOptions,
		signal?: AbortSignal,
	): Promise<string> {
		const DEFAULT_TITLE = "New Chat";
		try {
			const modelInstance = this.modelModule.getModel();
			const modelOptions = this.modelModule.getModelOptions();
			const messages = modelInstance.generateMessages({
				query,
				systemPrompt: await generateTitlePrompt(this.memoryModule),
			});
			const response = await modelInstance.fetch(messages, {
				...(options ?? modelOptions),
				signal,
			});
			return response.content || DEFAULT_TITLE;
		} catch (error) {
			// An abort (the client left) is not a title failure.
			if (signal?.aborted) return DEFAULT_TITLE;
			loggers.intent.error("Error generating title", {
				error,
				query,
			});
			return DEFAULT_TITLE;
		}
	}

	public async filterThinkingDataForStorage(
		data: Extract<StreamEvent, { event: "thinking_process" }>["data"],
	): Promise<Extract<StreamEvent, { event: "thinking_process" }>["data"]> {
		const sanitized = sanitizeThinkingData(data);
		if (this.piiService?.getMode() !== PIIFilterMode.MASK) {
			return sanitized;
		}

		return {
			...sanitized,
			title: await this.piiService.filterText(sanitized.title),
			description: await this.piiService.filterText(sanitized.description),
		};
	}

	/**
	 * Main entry point for processing streaming user queries.
	 *
	 * Handles the complete query lifecycle:
	 * 1. Loads or creates thread from memory
	 * 2. Detects intent from the query
	 * 3. Fulfills the intent with streaming AI response
	 * 4. Updates conversation history in real-time
	 *
	 * @param threadMetadata - Metadata containing type, userId, and optional threadId
	 * @param threadMetadata.type - The type of thread (e.g., chat, workflow)
	 * @param threadMetadata.userId - The user's unique identifier
	 * @param threadMetadata.threadId - Optional thread identifier
	 * @param query - The user's input query
	 * @param isA2A - Called from the A2A server (an unknown threadId creates the thread)
	 * @param signal - Aborts the request when the client goes away; an abort
	 *   before fulfillment starts ends quietly with nothing stored
	 * @returns AsyncGenerator yielding StreamEvent objects for SSE
	 */
	public async *handleQuery(
		threadMetadata: {
			type: ThreadType;
			userId: string;
			threadId?: string;
			workflowId?: string;
			title?: string;
			options?: ModelFetchOptions;
		},
		queryData: {
			query: string;
			displayQuery?: string;
			documentIds?: string[];
		},
		isA2A?: boolean,
		signal?: AbortSignal,
	): AsyncGenerator<StreamEvent> {
		const {
			type,
			userId,
			workflowId,
			title: inputTitle,
			options,
		} = threadMetadata;
		const { displayQuery } = queryData;
		// Request bodies are untyped; accept only a real array of non-empty strings.
		const documentIds = Array.isArray(queryData.documentIds)
			? queryData.documentIds.filter(
					(id): id is string => typeof id === "string" && id.length > 0,
				)
			: undefined;
		let { query } = queryData;
		const threadMemory = this.memoryModule.getThreadMemory();

		// PII filtering on input
		const piiMode = this.piiService?.getMode() ?? PIIFilterMode.DISABLED;
		if (piiMode === PIIFilterMode.REJECT && this.piiService) {
			const hasPII = await this.piiService.containsPII(query);
			if (hasPII) {
				yield {
					event: "text_chunk",
					data: { delta: "개인정보 내역은 처리할 수 없습니다." },
				};
				return;
			}
		} else if (piiMode === PIIFilterMode.MASK && this.piiService) {
			query = await this.piiService.filterText(query);
		}

		// 1. Load or create thread
		let threadId = threadMetadata.threadId;
		let thread: ThreadObject | undefined;
		if (threadId) {
			thread = await threadMemory?.getThread(userId, threadId);
			if (!thread && !isA2A) {
				throw new AinHttpError(StatusCodes.NOT_FOUND, "Thread not found");
			}
		}

		threadId ??= randomUUID();
		// From here on every log line in this request carries the threadId.
		updateRequestContext({ threadId });
		let triggerResult:
			| Awaited<ReturnType<IntentTriggerService["intentTriggering"]>>
			| undefined;
		// Routing (and title) may be cut short by the client leaving: end
		// quietly before anything is stored. Other errors propagate.
		const untilAbort = async <T>(work: Promise<T>): Promise<T | undefined> => {
			try {
				const result = await work;
				return signal?.aborted ? undefined : result;
			} catch (error) {
				if (signal?.aborted) return undefined;
				throw error;
			}
		};
		if (!thread) {
			// A new thread has no history, so routing need not wait for it, and
			// routes before the thread exists so an abort leaves nothing behind.
			const started = await untilAbort(
				Promise.all([
					type === ThreadType.WORKFLOW && inputTitle
						? inputTitle
						: isA2A
							? // Nobody reads a peer agent's thread title; don't spend a model call on it.
								query.slice(0, 50)
							: this.generateTitle(query, options, signal),
					this.intentTriggerService.intentTriggering(query, undefined, signal),
				]),
			);
			if (!started) return;
			const [title, routed] = started;
			triggerResult = routed;
			const metadata: ThreadMetadata = (await threadMemory?.createThread(
				type,
				userId,
				threadId,
				title,
				workflowId,
			)) || { type, userId, threadId, title, workflowId };
			thread = { ...metadata, messages: [] };
			loggers.intent.info(`Create new thread: ${threadId}`);
			yield {
				event: "thread_id",
				data: { type, userId, threadId, title, workflowId },
			};
		}

		// 2. intent triggering (already done above for a new thread)
		triggerResult ??= await untilAbort(
			this.intentTriggerService.intentTriggering(query, thread, signal),
		);
		if (!triggerResult) return;
		const { intents: triggeredIntents } = triggerResult;
		loggers.intent.debug("Triggered intents", { triggeredIntents });

		// only add for storage, not for inference
		// use displayQuery for better UX in enterprise application
		await this.addTextMessage(
			userId,
			threadId,
			MessageRole.USER,
			displayQuery || query,
			{
				intents: triggeredIntents
					.filter((intent) => !!intent.intent)
					.map((intent) => ({
						id: intent.intent?.id,
						subquery: intent.subquery,
					})),
				query: !displayQuery ? undefined : query,
				documentIds: documentIds?.length ? documentIds : undefined,
			},
		);

		// Attached documents: resolve fresh content into this turn's context for
		// fulfillment only (never on the thread, never persisted); triggering
		// above ran on the short query so the body is immune to subquery rewriting.
		const piiService = this.piiService;
		const maskFilter =
			piiService && piiService.getMode() === PIIFilterMode.MASK
				? (text: string) => piiService.filterText(text)
				: undefined;
		const turn: TurnContext = {
			attachedDocuments: await renderAttachedDocuments(
				this.memoryModule,
				thread,
				documentIds,
				maskFilter,
			),
			priorResults: [],
		};

		// 3. intent fulfillment
		const stream = this.intentFulfillService.intentFulfill(
			triggeredIntents,
			thread,
			query,
			turn,
			signal,
		);

		for await (const event of stream) {
			yield event;
		}
	}
}

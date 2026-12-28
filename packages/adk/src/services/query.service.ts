import { randomUUID } from "node:crypto";
import { StatusCodes } from "http-status-codes";
import type {
	MemoryModule,
	ModelFetchOptions,
	ModelModule,
} from "@/modules/index.js";
import { AinHttpError } from "@/types/agent.js";
import {
	type CanonicalMessageObject,
	type MessageObject,
	MessageRole,
	type ThreadMetadata,
	type ThreadObject,
	ThreadType,
} from "@/types/memory.js";
import type {
	QueryExecutionInput,
	QueryMessageInput,
} from "@/types/message-input";
import type { TurnContext } from "@/types/model-context";
import type { StreamEvent } from "@/types/stream";
import { renderAttachedDocuments } from "@/utils/attached-documents.js";
import { loggers } from "@/utils/logger.js";
import {
	clipArtifactPreviews,
	createMessageFromQueryInput,
	createModelInputMessage,
	createModelInputMessageFromQueryInput,
	normalizeThreadObject,
	serializeMessageForModelFallback,
	serializePartForModelFallback,
} from "@/utils/message";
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

	public async addToThreadMessages(
		userId: string,
		threadId: string,
		messages: MessageObject[],
	): Promise<void> {
		await this.memoryModule
			.getThreadMemory()
			?.addMessagesToThread(userId, threadId, messages);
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
			const messages = await modelInstance.generateMessages({
				query,
				input: createModelInputMessage({ text: query }),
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
	private async maskQueryInput(
		input: QueryMessageInput,
		piiService: PIIService,
	): Promise<QueryMessageInput> {
		const parts = await Promise.all(
			input.parts.map(async (part) => {
				if (part.kind === "text") {
					return { ...part, text: await piiService.filterText(part.text) };
				}
				if (part.kind === "artifact") {
					return part.previewText
						? {
								...part,
								previewText: await piiService.filterText(part.previewText),
							}
						: part;
				}
				// Structured data can't be masked in place; keep its masked text form.
				return {
					kind: "text" as const,
					text: await piiService.filterText(
						serializePartForModelFallback(part),
					),
				};
			}),
		);
		return { parts };
	}

	public async *handleQuery(
		threadMetadata: {
			type: ThreadType;
			userId: string;
			threadId?: string;
			workflowId?: string;
			title?: string;
			options?: ModelFetchOptions;
		},
		queryData: QueryExecutionInput,
		isA2A?: boolean,
		signal?: AbortSignal,
	): AsyncGenerator<
		StreamEvent,
		CanonicalMessageObject | undefined,
		undefined
	> {
		const {
			type,
			userId,
			workflowId,
			title: inputTitle,
			options,
		} = threadMetadata;
		const { displayQuery } = queryData;
		let { input } = queryData;
		const originalQuery = queryData.query;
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
				const rejectedMessage = createMessageFromQueryInput({
					messageId: randomUUID(),
					role: MessageRole.MODEL,
					timestamp: Date.now(),
					input: {
						parts: [
							{
								kind: "text",
								text: "개인정보 내역은 처리할 수 없습니다.",
							},
						],
					},
				});
				yield {
					event: "message_start",
					data: {
						messageId: rejectedMessage.messageId,
						role: rejectedMessage.role,
					},
				};
				yield {
					event: "part_delta",
					data: {
						messageId: rejectedMessage.messageId,
						partIndex: 0,
						part: { kind: "text" },
						delta: "개인정보 내역은 처리할 수 없습니다.",
					},
				};
				yield {
					event: "text_chunk",
					data: { delta: "개인정보 내역은 처리할 수 없습니다." },
				};
				yield {
					event: "message_complete",
					data: {
						message: rejectedMessage,
					},
				};
				return rejectedMessage;
			}
		} else if (piiMode === PIIFilterMode.MASK && this.piiService) {
			query = await this.piiService.filterText(query);
			// The structured input is both persisted and replayed to the model as
			// history, so it must be masked too — per part, keeping artifact refs.
			if (input && query !== originalQuery) {
				input = await this.maskQueryInput(input, this.piiService);
			}
		}

		// Routing and the title see only the head of each attached file's
		// extracted text; fulfillment below gets the full query.
		const clippedParts = input && clipArtifactPreviews(input.parts);
		const routingQuery =
			input && clippedParts?.some((part, i) => part !== input?.parts[i])
				? serializeMessageForModelFallback(
						createModelInputMessageFromQueryInput({
							input: { parts: clippedParts },
						}),
					)
				: query;

		// 1. Load or create thread
		let threadId = threadMetadata.threadId;
		let thread: ThreadObject | undefined;
		if (threadId) {
			const storedThread = await threadMemory?.getThread(userId, threadId);
			thread = storedThread ? normalizeThreadObject(storedThread) : undefined;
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
							: this.generateTitle(routingQuery, options, signal),
					this.intentTriggerService.intentTriggering(
						routingQuery,
						undefined,
						signal,
					),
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
			this.intentTriggerService.intentTriggering(routingQuery, thread, signal),
		);
		if (!triggerResult) return;
		// The router echoes its (clipped) question as subquery; workflows and
		// hooks read the file text from there, so hand them the full query.
		const triggeredIntents = triggerResult.intents.map((t) =>
			t.subquery === routingQuery ? { ...t, subquery: query } : t,
		);
		loggers.intent.debug("Triggered intents", {
			// subqueries may carry whole attached files
			triggeredIntents: triggeredIntents.map((t) => ({
				...t,
				subquery: t.subquery?.slice(0, 200),
			})),
		});

		// only add for storage, not for inference
		await this.addToThreadMessages(userId, threadId, [
			createMessageFromQueryInput({
				messageId: randomUUID(),
				role: MessageRole.USER,
				timestamp: Date.now(),
				input: input ?? {
					parts: [{ kind: "text", text: query }],
				},
				// use displayQuery for better UX in enterprise application
				displayText: displayQuery,
				metadata: {
					intents: triggeredIntents
						.filter((intent) => !!intent.intent)
						.map((intent) => ({
							id: intent.intent?.id,
							// omit when it is the whole query (already stored in parts)
							subquery: intent.subquery === query ? undefined : intent.subquery,
						})),
					query: !displayQuery ? undefined : query,
					documentIds: documentIds?.length ? documentIds : undefined,
				},
			}),
		]);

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
				queryData.canReadDocument,
			),
			priorResults: [],
			input: input
				? createModelInputMessageFromQueryInput({ input })
				: createModelInputMessage({ text: query }),
			// Native bytes can't be text-masked or PII-checked, so any PII
			// filtering limits the model to the (filtered) text fallback.
			resolveArtifactContent:
				piiMode === PIIFilterMode.DISABLED
					? queryData.resolveArtifactContent
					: undefined,
		};

		// 3. intent fulfillment
		const stream = this.intentFulfillService.intentFulfill(
			triggeredIntents,
			thread,
			query,
			turn,
			signal,
		);

		while (true) {
			const result = await stream.next();
			if (result.done) {
				return result.value;
			}
			yield result.value;
		}
	}
}

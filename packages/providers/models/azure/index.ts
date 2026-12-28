import {
	type AssistantToolCallTurn,
	BaseModel,
	type ModelFetchOptions,
	type ModelGenerateMessagesParams,
	type ToolResultMessage,
} from "@ainetwork/adk/modules";
import type {
	ConnectorTool,
	FetchResponse,
	ToolCall,
} from "@ainetwork/adk/types/connector";
import {
	type ArtifactContentPart,
	MessageRole,
} from "@ainetwork/adk/types/memory";
import type { ContextMessage } from "@ainetwork/adk/types/model-context";
import type {
	LLMStream,
	StreamChunk,
	ToolCallDelta,
} from "@ainetwork/adk/types/stream";
import { loggers } from "@ainetwork/adk/utils/logger";
import { AzureOpenAI as AzureOpenAIClient } from "openai";
import type {
	ChatCompletionMessageParam as CCMessageParam,
	ChatCompletionChunk,
	ChatCompletionContentPartImage,
	ChatCompletionMessageFunctionToolCall,
	ChatCompletionMessageToolCall,
	ChatCompletionTool,
} from "openai/resources";

const DEFAULT_TIMEOUT_MS = 120_000;
const DEFAULT_MAX_RETRIES = 1;
const PROVIDER = "azure-openai";
const NATIVE_IMAGE_MIME_TYPES = new Set([
	"image/png",
	"image/jpeg",
	"image/webp",
	"image/gif",
]);
// ponytail: fixed per-request budget (raw bytes, ~20MB as base64); make it a constructor option if deployments differ
const MAX_INLINE_BYTES = 15 * 1024 * 1024;

export interface AzureOpenAIConfig {
	endpoint?: string;
	deployment?: string;
	baseUrl?: string;
	apiKey: string;
	apiVersion: string;
	modelName: string;
	/** Request timeout in milliseconds. Defaults to 120000 (2 minutes). */
	timeout?: number;
	/** Maximum number of automatic retries. Defaults to 1. */
	maxRetries?: number;
	/** Send attached image artifacts as native content blocks. Defaults to
	 * true; set false for deployments without vision input, which otherwise
	 * reject the request. */
	nativeInput?: boolean;
}

export class AzureOpenAI extends BaseModel<CCMessageParam, ChatCompletionTool> {
	private client: AzureOpenAIClient;
	private modelName: string;
	private nativeInput: boolean;

	constructor({
		endpoint,
		deployment,
		baseUrl,
		apiKey,
		apiVersion,
		modelName,
		timeout = DEFAULT_TIMEOUT_MS,
		maxRetries = DEFAULT_MAX_RETRIES,
		nativeInput = true,
	}: AzureOpenAIConfig) {
		super();
		const options = {
			endpoint,
			apiKey,
			deployment,
			apiVersion,
			baseURL: baseUrl,
			timeout,
			maxRetries,
		};
		this.client = new AzureOpenAIClient(options);
		this.modelName = modelName;
		this.nativeInput = nativeInput;
	}

	private getMessageRole(role: MessageRole) {
		switch (role) {
			case MessageRole.USER:
				return "user";
			case MessageRole.MODEL:
			// History TOOL messages carry no tool_call_id, so a "tool" turn
			// would be rejected; replay them as assistant text.
			case MessageRole.TOOL:
				return "assistant";
			case MessageRole.SYSTEM:
				return "system";
			default:
				return "system";
		}
	}

	private logCallStart(method: string, messageCount: number, toolCount = 0) {
		loggers.model.debug(`[${PROVIDER}] ${method} start`, {
			provider: PROVIDER,
			model: this.modelName,
			messageCount,
			toolCount,
		});
	}

	private logCallSuccess(method: string, startedAt: number) {
		loggers.model.info(`[${PROVIDER}] ${method} complete`, {
			provider: PROVIDER,
			model: this.modelName,
			durationMs: Date.now() - startedAt,
		});
	}

	private logCallFailure(method: string, startedAt: number, error: unknown) {
		loggers.model.error(`[${PROVIDER}] ${method} failed`, {
			provider: PROVIDER,
			model: this.modelName,
			durationMs: Date.now() - startedAt,
			error: error instanceof Error ? error.message : String(error),
		});
	}

	/**
	 * Loads image artifacts among `parts` as image_url blocks while `budget`
	 * (shared across one request, MAX_INLINE_BYTES) lasts. Anything skipped or
	 * failing stays as the text fallback already serialized for that message.
	 */
	private async loadImageParts(
		parts: unknown,
		params: ModelGenerateMessagesParams,
		budget: { usedBytes: number },
	): Promise<ChatCompletionContentPartImage[]> {
		const { resolveArtifactContent } = params;
		if (!this.nativeInput || !resolveArtifactContent || !Array.isArray(parts)) {
			return [];
		}

		const images: ChatCompletionContentPartImage[] = [];
		for (const part of parts as ArtifactContentPart[]) {
			if (
				part?.kind !== "artifact" ||
				!part.mimeType ||
				!NATIVE_IMAGE_MIME_TYPES.has(part.mimeType) ||
				part.size === undefined ||
				budget.usedBytes + part.size > MAX_INLINE_BYTES
			) {
				continue;
			}
			try {
				const { body } = await resolveArtifactContent(part.artifactId);
				budget.usedBytes += part.size;
				images.push({
					type: "image_url",
					image_url: {
						url: `data:${part.mimeType};base64,${Buffer.from(body).toString("base64")}`,
					},
				});
			} catch (error) {
				loggers.model.warn(`[${PROVIDER}] artifact load failed`, {
					artifactId: part.artifactId,
					error: error instanceof Error ? error.message : String(error),
				});
			}
		}
		return images;
	}

	async generateMessages(
		params: ModelGenerateMessagesParams,
	): Promise<CCMessageParam[]> {
		const { query, history = [], systemPrompt } = params;
		const messages: CCMessageParam[] = !systemPrompt
			? []
			: [{ role: "system", content: systemPrompt.trim() }];
		const budget = { usedBytes: 0 };
		const images = await this.loadImageParts(params.input?.parts, params, budget);
		// Earlier user turns keep their images at their original position, so
		// the request prefix stays identical across turns (prompt caching).
		// Loaded newest first: when the byte budget runs out, the oldest drop.
		// ponytail: user turns only (assistant content cannot carry images
		// here); tool-generated images are not replayed.
		const historyImages = new Map<
			ContextMessage,
			ChatCompletionContentPartImage[]
		>();
		for (const entry of [...history].reverse()) {
			if (entry.role === MessageRole.USER) {
				historyImages.set(
					entry,
					await this.loadImageParts(entry.artifacts, params, budget),
				);
			}
		}
		const sessionContent: CCMessageParam[] = history.map(
			(entry): CCMessageParam => {
				const replayed = historyImages.get(entry);
				if (replayed?.length) {
					return {
						role: "user",
						content: [{ type: "text", text: entry.text }, ...replayed],
					};
				}
				return {
					role: this.getMessageRole(entry.role),
					content: entry.text,
				};
			},
		);
		const userContent: CCMessageParam = {
			role: "user",
			content: images.length
				? [{ type: "text", text: query }, ...images]
				: query,
		};
		return messages.concat(sessionContent).concat(userContent);
	}

	appendAssistantToolCallTurn(
		messages: CCMessageParam[],
		turn: AssistantToolCallTurn,
	): void {
		messages.push({
			role: "assistant",
			content: turn.content,
			tool_calls: turn.toolCalls.map(
				(tc): ChatCompletionMessageFunctionToolCall => ({
					id: tc.id,
					type: "function",
					function: {
						name: tc.function.name,
						arguments: tc.function.arguments,
					},
				}),
			),
		});
	}

	appendToolResult(
		messages: CCMessageParam[],
		result: ToolResultMessage,
	): void {
		messages.push({
			role: "tool",
			tool_call_id: result.toolCallId,
			content: result.content,
		});
	}

	async fetch(
		messages: CCMessageParam[],
		options?: ModelFetchOptions,
	): Promise<FetchResponse> {
		const startedAt = Date.now();
		this.logCallStart("fetch", messages.length);
		try {
			const response = await this.client.chat.completions.create(
				{
					model: this.modelName,
					messages,
					reasoning_effort: options?.reasoning,
					verbosity: options?.verbosity,
					...(options?.responseSchema
						? {
								response_format: {
									type: "json_schema",
									json_schema: {
										name: options.responseSchema.name,
										schema: options.responseSchema.schema,
										strict: true,
									},
								},
							}
						: {}),
				},
				{ signal: options?.signal },
			);
			this.logCallSuccess("fetch", startedAt);

			return {
				content: response.choices[0].message.content || undefined,
			};
		} catch (error) {
			this.logCallFailure("fetch", startedAt, error);
			throw error;
		}
	}

	async fetchWithContextMessage(
		messages: CCMessageParam[],
		functions: ChatCompletionTool[],
		options?: ModelFetchOptions,
	): Promise<FetchResponse> {
		if (functions.length > 0) {
			const startedAt = Date.now();
			this.logCallStart(
				"fetchWithContextMessage",
				messages.length,
				functions.length,
			);
			try {
				const response = await this.client.chat.completions.create(
					{
						model: this.modelName,
						messages,
						tools: functions,
						tool_choice: options?.toolChoice ?? "auto",
						reasoning_effort: options?.reasoning,
						verbosity: options?.verbosity,
					},
					{ signal: options?.signal },
				);
				this.logCallSuccess("fetchWithContextMessage", startedAt);

				const { content, tool_calls } = response.choices[0].message;

				const toolCalls: ToolCall[] | undefined = tool_calls?.map(
					(value: ChatCompletionMessageToolCall) => {
						const v = value as ChatCompletionMessageFunctionToolCall;
						let args: Record<string, unknown>;
						try {
							args = JSON.parse(v.function.arguments);
						} catch {
							// Forward the raw argument string so the caller can surface it
							// (and the model can self-correct) instead of killing the fetch.
							args = { __raw: v.function.arguments };
						}
						return {
							name: v.function.name,
							arguments: args,
						};
					},
				);

				return {
					content: content || undefined,
					toolCalls,
				};
			} catch (error) {
				this.logCallFailure("fetchWithContextMessage", startedAt, error);
				throw error;
			}
		}
		return await this.fetch(messages, options);
	}

	async fetchStreamWithContextMessage(
		messages: CCMessageParam[],
		functions: ChatCompletionTool[],
		options?: ModelFetchOptions,
	): Promise<LLMStream> {
		const startedAt = Date.now();
		this.logCallStart(
			"fetchStreamWithContextMessage",
			messages.length,
			functions.length,
		);
		try {
			const stream = await this.client.chat.completions.create(
				{
					model: this.modelName,
					messages,
					...(functions.length > 0
						? {
								tools: functions,
								tool_choice: options?.toolChoice ?? "auto",
							}
						: {}),
					stream: true,
					reasoning_effort: options?.reasoning,
					verbosity: options?.verbosity,
				},
				{ signal: options?.signal },
			);
			return this.withStreamLogging(
				this.createOpenAIStreamAdapter(stream),
				"fetchStreamWithContextMessage",
				startedAt,
			);
		} catch (error) {
			this.logCallFailure("fetchStreamWithContextMessage", startedAt, error);
			throw error;
		}
	}

	/**
	 * Wraps an LLMStream so the completion log covers the whole stream
	 * lifetime, not just the initial request.
	 */
	private withStreamLogging(
		stream: LLMStream,
		method: string,
		startedAt: number,
	): LLMStream {
		const logSuccess = () => this.logCallSuccess(method, startedAt);
		const logFailure = (error: unknown) =>
			this.logCallFailure(method, startedAt, error);
		return {
			...stream,
			async *[Symbol.asyncIterator](): AsyncIterator<StreamChunk> {
				try {
					yield* stream;
					logSuccess();
				} catch (error) {
					logFailure(error);
					throw error;
				}
			},
		};
	}

	// NOTE(yoojin): Need to switch API Stream type to LLMStream.
	private createOpenAIStreamAdapter(
		openaiStream: AsyncIterable<ChatCompletionChunk>,
	): LLMStream {
		return {
			async *[Symbol.asyncIterator](): AsyncIterator<StreamChunk> {
				for await (const openaiChunk of openaiStream) {
					const choice = openaiChunk.choices[0];
					if (choice) {
						const streamChunk: StreamChunk = {
							delta: {
								role: choice.delta?.role || undefined,
								content: choice.delta?.content || undefined,
								tool_calls: choice.delta?.tool_calls?.map(
									(tc) =>
										({
											index: tc.index,
											id: tc.id,
											type: tc.type,
											function: tc.function,
										}) as ToolCallDelta,
								),
							},
							finish_reason: choice.finish_reason as any,
							metadata: {
								provider: "openai",
								model: openaiChunk.model,
								id: openaiChunk.id,
							},
						};
						yield streamChunk;
					}
				}
			},
			metadata: { provider: "openai" },
		};
	}

	convertToolsToFunctions(tools: ConnectorTool[]): ChatCompletionTool[] {
		const functions: ChatCompletionTool[] = [];
		for (const tool of tools) {
			functions.push({
				type: "function",
				function: {
					name: tool.toolName,
					description: tool.description,
					parameters: tool.inputSchema,
				},
			});
		}
		return functions;
	}
}

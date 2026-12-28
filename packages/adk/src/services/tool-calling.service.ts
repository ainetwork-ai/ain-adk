import { getManifest } from "@/config/manifest";
import type { A2AModule, MCPModule, ModelModule, ToolModule } from "@/modules";
import { CONNECTOR_PROTOCOL_TYPE, type ConnectorTool } from "@/types/connector";
import type { ArtifactContentPart, ThreadObject } from "@/types/memory";
import type { AssembledToolCall, StreamEvent } from "@/types/stream";
import { loggers } from "@/utils/logger";
import { mergeGenerators } from "@/utils/merge-streams";
import { serializePartForModelFallback } from "@/utils/message";
import {
	splitAdkToolArgs,
	truncateThinkingDescription,
} from "@/utils/tool-args";
import type { ArtifactService } from "./artifact.service";

export type ToolCallingMode = "all" | "mcp";

/**
 * Hard cap on the tool-calling iteration loop. The loop normally exits when
 * the model returns a turn with no tool_calls; the cap is a defense-in-depth
 * guard against runaway interactions caused by protocol drift or persistent
 * model loops.
 */
export const MAX_TOOL_ITERATIONS = 15;

/** Max A2A calls to one agent within one `run` (duplicates are not counted). */
export const MAX_A2A_CALLS_PER_AGENT = 3;

/** Failed A2A calls to one agent within one `run` before it is no longer called. */
export const MAX_A2A_FAILURES_PER_AGENT = 2;

type ToolResult = { content: string; isError?: true };
/** Per-run settings every tool call of the run shares. */
type ToolRunContext = {
	thread: ThreadObject;
	/** false: MCP binaries are omitted instead of stored (see MCPModule.useTool). */
	storeArtifacts?: boolean;
	/** Current-turn artifacts forwarded to A2A agents as shared links. */
	attachments?: ArtifactContentPart[];
};
type ToolJob = {
	position: number;
	toolCallId: string;
	toolName: string;
	selectedTool: ConnectorTool;
	protocolArgs: Record<string, unknown>;
	/** Text sent to an A2A agent; the user query unless the model wrote one. */
	request: string;
	/** A2A only: set when the agent reached the failure cap; skip the call. */
	blocked?: () => string | undefined;
	/** A2A only: un-records the request (may be asked again) and counts the failure. */
	onFailure?: () => void;
	/**
	 * A2A only, for a call queued behind another call to the same agent: it may
	 * still be blocked, so it is announced (and counted) only when it starts.
	 */
	start?: () => StreamEvent;
};

export class ToolCallingService {
	private modelModule: ModelModule;
	private a2aModule?: A2AModule;
	private mcpModule?: MCPModule;

	constructor(
		modelModule: ModelModule,
		a2aModule?: A2AModule,
		mcpModule?: MCPModule,
		private readonly artifactService?: ArtifactService,
		private readonly toolModule?: ToolModule,
	) {
		this.modelModule = modelModule;
		this.a2aModule = a2aModule;
		this.mcpModule = mcpModule;
	}

	async getTools(params: {
		toolPrompt: string;
		mode?: ToolCallingMode;
	}): Promise<ConnectorTool[]> {
		const tools: ConnectorTool[] = [];
		this.mcpModule && tools.push(...this.mcpModule.getTools(params.toolPrompt));
		this.toolModule &&
			tools.push(...this.toolModule.getTools(params.toolPrompt));
		if (params.mode !== "mcp") {
			this.a2aModule &&
				tools.push(...(await this.a2aModule.getTools(params.toolPrompt)));
		}
		return tools;
	}

	async *run(params: {
		messages: unknown[];
		tools: ConnectorTool[];
		query: string;
		thread: ThreadObject;
		toolChoice?: "auto" | "required";
		/** false: MCP binaries are omitted instead of stored (see MCPModule.useTool). */
		storeArtifacts?: boolean;
		/** Current-turn artifacts forwarded to A2A agents as shared links. */
		attachments?: ArtifactContentPart[];
		/** Checked before each model call and tool execution; aborted → return. */
		signal?: AbortSignal;
	}): AsyncGenerator<StreamEvent, { toolCallsExecuted: number }, unknown> {
		const { signal } = params;
		const context: ToolRunContext = {
			thread: params.thread,
			storeArtifacts: params.storeArtifacts,
			attachments: params.attachments,
		};
		const modelInstance = this.modelModule.getModel();
		const modelOptions = this.modelModule.getModelOptions();
		// Per connector: the trimmed requests already sent in this run.
		const a2aRequests = new Map<string, Set<string>>();
		const a2aFailures = new Map<string, number>();
		const failureCapMessage = (key: string, toolName: string) =>
			(a2aFailures.get(key) ?? 0) >= MAX_A2A_FAILURES_PER_AGENT
				? `A2A agent "${toolName}" failed ${MAX_A2A_FAILURES_PER_AGENT} times for this request. Do not call it again.`
				: undefined;
		let executed = 0;
		let isFirstCall = true;

		for (let iteration = 0; iteration < MAX_TOOL_ITERATIONS; iteration++) {
			if (signal?.aborted) return { toolCallsExecuted: executed };
			const functions = modelInstance.convertToolsToFunctions(params.tools);
			const toolChoice =
				isFirstCall && params.toolChoice === "required" && functions.length > 0
					? ("required" as const)
					: ("auto" as const);
			const options = { ...modelOptions, toolChoice, signal };
			const assembledToolCalls: AssembledToolCall[] = [];
			let assistantText = "";

			try {
				const responseStream =
					await modelInstance.fetchStreamWithContextMessage(
						params.messages,
						functions,
						options,
					);
				isFirstCall = false;

				for await (const chunk of responseStream) {
					const delta = chunk.delta;
					if (delta?.tool_calls) {
						for (const { index, id, function: func } of delta.tool_calls) {
							assembledToolCalls[index] ??= {
								id: "",
								type: "function",
								function: { name: "", arguments: "" },
							};

							if (id) assembledToolCalls[index].id = id;
							if (func?.name)
								assembledToolCalls[index].function.name = func.name;
							if (func?.arguments) {
								assembledToolCalls[index].function.arguments += func.arguments;
							}
						}
					} else if (chunk.delta?.content) {
						assistantText += chunk.delta.content;
						yield {
							event: "text_chunk",
							data: { delta: chunk.delta.content },
						};
					}
				}
			} catch (error) {
				// The provider's abort error is not a failure: the caller cancelled.
				if (signal?.aborted) return { toolCallsExecuted: executed };
				throw error;
			}

			loggers.intentStream.debug("assembledToolCalls", {
				threadId: params.thread.threadId,
				assembledToolCalls,
			});

			if (assembledToolCalls.length === 0) {
				return { toolCallsExecuted: executed };
			}

			modelInstance.appendAssistantToolCallTurn(params.messages, {
				content: assistantText.length > 0 ? assistantText : null,
				toolCalls: assembledToolCalls,
			});

			if (signal?.aborted) return { toolCallsExecuted: executed };

			// Results by call position; units run concurrently, results are
			// appended in call order once every unit has finished.
			const results: ToolResult[] = [];
			const units: AsyncGenerator<StreamEvent, void>[] = [];
			const a2aLanes = new Map<string, ToolJob[]>();

			for (const [position, toolCall] of assembledToolCalls.entries()) {
				const toolName = toolCall.function.name;
				const reject = (content: string) => {
					results[position] = { content, isError: true };
				};
				const selectedTool = params.tools.find((t) => t.toolName === toolName);
				if (!selectedTool) {
					loggers.intent.warn("Tool not found", {
						toolName,
						toolCallId: toolCall.id,
					});
					reject(`Tool "${toolName}" is not available.`);
					continue;
				}

				let toolArgs: Record<string, unknown>;
				try {
					toolArgs = JSON.parse(toolCall.function.arguments || "{}");
				} catch (error) {
					loggers.intent.warn("Invalid tool arguments JSON", {
						toolName,
						arguments: toolCall.function.arguments,
						error,
					});
					reject(`Invalid tool arguments JSON: ${toolCall.function.arguments}`);
					continue;
				}

				const { thinkingText, protocolArgs } = splitAdkToolArgs(toolArgs);
				const job: ToolJob = {
					position,
					toolCallId: toolCall.id || `${toolName}-${Date.now()}`,
					toolName,
					selectedTool,
					protocolArgs,
					request: params.query,
				};
				const announcement: StreamEvent = {
					event: "thinking_process",
					data: {
						title: `[${getManifest().name}] ${selectedTool.protocol} 실행: ${toolName}`,
						description: truncateThinkingDescription(thinkingText),
					},
				};

				if (selectedTool.protocol === CONNECTOR_PROTOCOL_TYPE.A2A) {
					const { request } = protocolArgs;
					if (typeof request === "string" && request.trim() !== "") {
						job.request = request;
					}
					const key = selectedTool.connectorName;
					const asked = a2aRequests.get(key) ?? new Set<string>();
					a2aRequests.set(key, asked);
					const failedOut = failureCapMessage(key, toolName);
					if (failedOut) {
						reject(failedOut);
						continue;
					}
					if (asked.has(job.request.trim())) {
						reject(
							`A2A agent "${toolName}" was already asked this exact request. Use the earlier answer.`,
						);
						continue;
					}
					if (asked.size >= MAX_A2A_CALLS_PER_AGENT) {
						reject(
							`A2A agent "${toolName}" call limit (${MAX_A2A_CALLS_PER_AGENT}) reached for this request.`,
						);
						continue;
					}
					const trimmed = job.request.trim();
					asked.add(trimmed);
					job.blocked = () => failureCapMessage(key, toolName);
					job.onFailure = () => {
						asked.delete(trimmed);
						a2aFailures.set(key, (a2aFailures.get(key) ?? 0) + 1);
					};
					const lane = a2aLanes.get(key);
					if (lane) {
						job.start = () => {
							executed += 1;
							return announcement;
						};
						lane.push(job);
						continue;
					}
					a2aLanes.set(key, [job]);
				} else {
					units.push(this.runJobs([job], results, context));
				}
				yield announcement;
				executed += 1;
			}

			for (const lane of a2aLanes.values()) {
				units.push(this.runJobs(lane, results, context));
			}
			yield* mergeGenerators(units);

			for (const [position, toolCall] of assembledToolCalls.entries()) {
				modelInstance.appendToolResult(params.messages, {
					toolCallId: toolCall.id,
					toolName: toolCall.function.name,
					...results[position],
				});
			}
		}

		loggers.intent.warn("Tool calling loop reached max iterations cap", {
			threadId: params.thread.threadId,
			maxIterations: MAX_TOOL_ITERATIONS,
		});
		if (signal?.aborted) return { toolCallsExecuted: executed };

		// One last call without tools so the user still gets an answer.
		try {
			const finalStream = await modelInstance.fetchStreamWithContextMessage(
				params.messages,
				[],
				{ ...modelOptions, toolChoice: "auto", signal },
			);
			for await (const chunk of finalStream) {
				if (chunk.delta?.content) {
					yield { event: "text_chunk", data: { delta: chunk.delta.content } };
				}
			}
		} catch (error) {
			if (!signal?.aborted) throw error;
		}
		return { toolCallsExecuted: executed };
	}

	/** Runs jobs one after another, storing each result at its call position. */
	private async *runJobs(
		jobs: ToolJob[],
		results: ToolResult[],
		context: ToolRunContext,
	): AsyncGenerator<StreamEvent, void> {
		for (const job of jobs) {
			// An earlier job in this lane may have used up the agent's failures.
			const blocked = job.blocked?.();
			if (blocked) {
				results[job.position] = { content: blocked, isError: true };
				continue;
			}
			if (job.start) yield job.start();
			const toolEvent = {
				toolCallId: job.toolCallId,
				protocol: job.selectedTool.protocol,
				toolName: job.toolName,
			};
			yield {
				event: "tool_start",
				data: { ...toolEvent, toolArgs: job.protocolArgs },
			};
			try {
				const content = yield* this.executeTool({ ...job, ...context });
				loggers.intent.debug("Tool Result", { toolResult: content });
				results[job.position] = { content };
			} catch (error) {
				job.onFailure?.();
				const message = error instanceof Error ? error.message : String(error);
				loggers.intent.error("Tool execution failed", {
					toolName: job.toolName,
					error: message,
				});
				results[job.position] = {
					content: `Tool "${job.toolName}" failed: ${message}`,
					isError: true,
				};
			}
			// Every tool_start gets its tool_output, failures included.
			yield {
				event: "tool_output",
				data: { ...toolEvent, result: results[job.position].content },
			};
		}
	}

	private async *executeTool(
		params: ToolRunContext & {
			toolName: string;
			selectedTool: ConnectorTool;
			protocolArgs: Record<string, unknown>;
			request: string;
		},
	): AsyncGenerator<StreamEvent, string, unknown> {
		const { selectedTool, toolName, protocolArgs, request, thread } = params;

		if (
			this.mcpModule &&
			selectedTool.protocol === CONNECTOR_PROTOCOL_TYPE.MCP
		) {
			loggers.intent.info("MCP tool call", {
				toolName,
				toolArgs: protocolArgs,
			});
			return yield* this.mcpModule.useTool(selectedTool, protocolArgs, {
				userId: thread.userId,
				threadId: thread.threadId,
				storeArtifacts: params.storeArtifacts,
			});
		}

		if (
			this.toolModule &&
			selectedTool.protocol === CONNECTOR_PROTOCOL_TYPE.FUNCTION
		) {
			loggers.intent.info("Function tool call", {
				toolName,
				toolArgs: protocolArgs,
			});
			const artifactService = this.artifactService;
			return yield* this.toolModule.useTool(selectedTool, protocolArgs, {
				userId: thread.userId,
				threadId: thread.threadId,
				storeArtifacts: params.storeArtifacts,
				openArtifact:
					artifactService &&
					((artifactId) =>
						artifactService.openDownload(thread.userId, artifactId)),
			});
		}

		if (
			this.a2aModule &&
			selectedTool.protocol === CONNECTOR_PROTOCOL_TYPE.A2A
		) {
			loggers.intent.info("A2A tool call", { toolName });
			// Only links a peer can open are sent: store-issued share URLs, or
			// absolute URLs a peer handed us earlier in the chain. Relative
			// URLs (our auth-gated download route) are dropped.
			const linked = (
				this.artifactService && params.attachments
					? await this.artifactService.shareArtifactParts(
							thread.userId,
							params.attachments,
						)
					: (params.attachments ?? [])
			).filter((part) =>
				/^[a-z][a-z0-9+.-]*:\/\//i.test(part.downloadUrl ?? ""),
			);
			// The peer reads each linked file itself, so our extracted text is
			// not sent: neither as part metadata nor inlined in the request.
			const attachments = linked.map((part) => ({
				...part,
				previewText: undefined,
			}));
			const peerRequest = linked.reduce(
				(text, part, index) =>
					text.replace(serializePartForModelFallback(part), () =>
						serializePartForModelFallback(attachments[index]),
					),
				request,
			);
			const a2aStream = this.a2aModule.useTool(
				selectedTool,
				peerRequest,
				thread.threadId,
				attachments,
			);
			// [peer's label, label + text read from our imported copy]
			const imported: [string, string][] = [];
			try {
				let result = await a2aStream.next();
				while (!result.done) {
					if (
						result.value.event === "artifact_ready" &&
						this.artifactService &&
						params.storeArtifacts !== false
					) {
						// Files the peer returned become this user's own artifacts.
						const part = await this.artifactService.importSharedArtifact(
							thread.userId,
							thread.threadId,
							result.value.data,
						);
						imported.push([
							serializePartForModelFallback(result.value.data),
							serializePartForModelFallback(part),
						]);
						yield { event: "artifact_ready", data: part };
					} else if (
						result.value.event === "thinking_process" ||
						result.value.event === "artifact_ready"
					) {
						yield result.value;
					}
					result = await a2aStream.next();
				}
				// The peer sent links only: give the model what was read from them.
				return imported.reduce(
					(text, [from, to]) => text.replace(from, () => to),
					result.value,
				);
			} finally {
				await a2aStream.return?.("");
			}
		}

		loggers.intent.warn(`Unrecognized tool type: ${selectedTool.protocol}`);
		return "";
	}
}

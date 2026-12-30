import { randomUUID } from "node:crypto";
import type {
	AgentCard,
	Message,
	MessageSendParams,
	Task,
	TaskStatusUpdateEvent,
	TextPart,
} from "@a2a-js/sdk";
import {
	type Client as A2AClient,
	ClientFactory,
	JsonRpcTransportFactory,
} from "@a2a-js/sdk/client";
import {
	CONNECTOR_PROTOCOL_TYPE,
	type ConnectorTool,
} from "@/types/connector.js";
import { ThreadType } from "@/types/memory.js";
import type { StreamEvent } from "@/types/stream.js";
import { addressFromPrivateKey, signA2AToken } from "@/utils/a2a-auth.js";
import { loggers } from "@/utils/logger.js";
import { sanitizeThinkingData, withAdkThinkingArg } from "@/utils/tool-args.js";
import { A2AConnector } from "./a2a.connector.js";

/**
 * Module for managing Agent-to-Agent (A2A) protocol connections.
 *
 * This module handles connections to other A2A-compatible agents, manages
 * conversation sessions, and provides an interface for inter-agent communication.
 * Supports multi-turn conversations with task and context tracking.
 */
// JSON.stringify(new Error(...)) is "{}" — message/stack are non-enumerable —
// which erases the failure cause from logs and tool results. Extract them.
const describeA2AError = (
	error: unknown,
): { message: string; stack?: string } =>
	error instanceof Error
		? { message: error.message, stack: error.stack }
		: { message: typeof error === "string" ? error : JSON.stringify(error) };

/** Remote task states that end the task without an answer. */
const FAILED_TASK_STATES = new Set(["failed", "rejected", "canceled"]);

/**
 * The remote agent ended the task in a failed state. Not a communication
 * failure, so it is not retried; the tool loop counts it as a failed call.
 */
class A2ATaskFailedError extends Error {}

/**
 * A fetch that adds a wallet-signed bearer token to every POST: one token per
 * HTTP request, bound to the URL it is sent to and its exact body.
 */
const createSigningFetch =
	(privateKey: string): typeof fetch =>
	async (input, init) => {
		if (init?.method?.toUpperCase() !== "POST") return fetch(input, init);
		if (typeof init.body !== "string") {
			throw new Error("A2A request body must be a string to be signed");
		}
		const aud =
			typeof input === "string"
				? input
				: input instanceof URL
					? input.href
					: input.url;
		const headers = new Headers(init.headers);
		headers.set(
			"Authorization",
			`Bearer ${signA2AToken({ privateKey, aud, body: init.body })}`,
		);
		return fetch(input, { ...init, headers });
	};

export class A2AModule {
	/** Communication attempts per send: the first call plus one retry. */
	private static readonly MAX_SEND_ATTEMPTS = 2;

	/** Map of A2A server URLs to their corresponding tool instances */
	private a2aConnectors: Map<string, A2AConnector> = new Map();
	/** In-flight A2A task id per `${connectorName}|${threadId}` */
	private a2aTasks: Map<string, string> = new Map();
	/** Sent as metadata.agentId: this agent's address when it signs, else random. */
	private agentId: string;
	private clientFactory: ClientFactory;

	/**
	 * @param options.privateKey - secp256k1 private key (64 hex characters,
	 *   with or without 0x). With it, every A2A request carries a token signed
	 *   by this key, and the key's address is sent as metadata.agentId.
	 * @throws Error if the private key is malformed
	 */
	constructor(options: { privateKey?: string } = {}) {
		const { privateKey } = options;
		if (privateKey === undefined) {
			this.agentId = randomUUID();
			this.clientFactory = new ClientFactory();
			return;
		}
		this.agentId = addressFromPrivateKey(privateKey);
		// Only the signed JSON-RPC transport (what /a2a speaks) is registered,
		// so a peer offering no JSON-RPC interface fails instead of getting an
		// unsigned request. The agent card is fetched by the default card
		// resolver with the plain global fetch.
		this.clientFactory = new ClientFactory({
			transports: [
				new JsonRpcTransportFactory({
					fetchImpl: createSigningFetch(privateKey),
				}),
			],
		});
	}

	/**
	 * Registers a new A2A peer server URL for connection.
	 *
	 * @param conns - Set of name, url pair
	 */
	public async addA2AConnector(conns: {
		[name: string]: string;
	}): Promise<void> {
		for (const [name, url] of Object.entries(conns)) {
			const conn = new A2AConnector(name, url);
			this.a2aConnectors.set(name, conn);
		}
	}

	public getA2AConnectors(): Array<{ name: string; url: string }> {
		const connectors: Array<{ name: string; url: string }> = [];
		for (const [name, connector] of this.a2aConnectors.entries()) {
			connectors.push({ name, url: connector.url });
		}
		return connectors;
	}

	public hasConnector(connectorName: string): boolean {
		return this.a2aConnectors.has(connectorName);
	}

	private taskKey(connectorName: string, threadId: string): string {
		return `${connectorName}|${threadId}`;
	}

	private async getOrCreateClient(connector: A2AConnector): Promise<A2AClient> {
		if (!connector.client) {
			connector.client = await this.clientFactory.createFromUrl(connector.url);
		}
		return connector.client;
	}

	/**
	 * Retrieves tools from all registered A2A peer servers.
	 *
	 * Attempts to connect to each registered server, fetch their agent cards,
	 * and create tool instances. Disables tools for unreachable servers.
	 *
	 * @returns Promise resolving to array of available A2A tools
	 */
	public async getTools(prompt: string): Promise<ConnectorTool[]> {
		const tools: ConnectorTool[] = [];
		for (const [name, conn] of this.a2aConnectors.entries()) {
			if (!conn.enabled) {
				continue; // skip disabled agent
			}

			try {
				const client = await this.getOrCreateClient(conn);
				const card: AgentCard = await client.getAgentCard();
				/* TODO: add each skill as tool? */
				const tool: ConnectorTool = {
					toolName: card.name.replaceAll(" ", "-"),
					connectorName: name,
					protocol: CONNECTOR_PROTOCOL_TYPE.A2A,
					description: card.description,
					inputSchema: withAdkThinkingArg(
						{
							type: "object",
							properties: {
								request: {
									type: "string",
									description: "하위 에이전트에게 보낼 완결된 요청문",
								},
							},
							required: ["request"],
						},
						prompt,
					),
				};

				tools.push(tool);
			} catch (_error: unknown) {
				// Agent not responded, just skip
			}
		}
		return tools;
	}

	/**
	 * Constructs a message payload for A2A communication.
	 *
	 * Includes session context (task ID and context ID) if available
	 * for maintaining conversation continuity.
	 *
	 * @param query - The message content to send
	 * @param threadId - The session identifier
	 * @param connectorName - The receiving connector; task ids are tracked per connector
	 * @returns Formatted Message object for A2A protocol
	 */
	public getMessagePayload(
		query: string,
		threadId: string,
		connectorName: string,
		metadata?: Record<string, unknown>,
	): Message {
		const messagePayload: Message = {
			messageId: randomUUID(),
			kind: "message",
			role: "user", // FIXME: it could be 'agent'
			metadata: {
				agentId: this.agentId,
				type: ThreadType.CHAT,
				...metadata,
			},
			parts: [
				{
					kind: "text",
					text: query,
				},
			],
			contextId: threadId,
		};

		const taskId = this.a2aTasks.get(this.taskKey(connectorName, threadId));
		if (taskId) {
			messagePayload.taskId = taskId;
		}

		return messagePayload;
	}

	private async *sendMessageToConnector(
		connector: A2AConnector,
		toolName: string,
		query: string,
		threadId: string,
		metadata?: Record<string, unknown>,
		signal?: AbortSignal,
	): AsyncGenerator<StreamEvent, string, unknown> {
		const finalText: string[] = [];
		const key = this.taskKey(connector.name, threadId);
		const messagePayload = this.getMessagePayload(
			query,
			threadId,
			connector.name,
			metadata,
		);
		const params: MessageSendParams = {
			message: messagePayload,
		};

		const failIfTerminal = (status?: Task["status"]) => {
			if (!status || !FAILED_TASK_STATES.has(status.state)) return;
			const text = status.message?.parts
				.filter((part) => part.kind === "text")
				.map((part: TextPart) => part.text)
				.join("\n");
			throw new A2ATaskFailedError(
				`A2A agent ${toolName} task ${status.state}${text ? `: ${text}` : ""}`,
			);
		};

		const client = await this.getOrCreateClient(connector);
		// Aborting this request closes the connection, and the receiver cancels
		// the task. It is aborted when this stream ends early or fails, and when
		// the caller's signal fires (even while waiting for the next event).
		const controller = new AbortController();
		const stop = () => controller.abort();
		signal?.addEventListener("abort", stop, { once: true });
		if (signal?.aborted) stop();
		try {
			const stream = client.sendMessageStream(params, {
				signal: controller.signal,
			});
			for await (const event of stream) {
				if (event.kind === "status-update") {
					const typedEvent = event as TaskStatusUpdateEvent;
					if (
						typedEvent.final &&
						typedEvent.status.state !== "input-required"
					) {
						this.a2aTasks.delete(key);
					}
					failIfTerminal(typedEvent.status);

					if (typedEvent.status.state === "working") {
						const text = (typedEvent.status.message?.parts[0] as TextPart)
							?.text;
						if (!text) {
							continue;
						}

						let thinkingData: {
							title: string;
							description: string;
							metadata?: Record<string, unknown>;
						};
						try {
							thinkingData = JSON.parse(text);
						} catch (error) {
							loggers.a2a.warn(
								"Failed to parse A2A working status as JSON; using plain text fallback",
								{ error, text },
							);
							thinkingData = { title: text, description: "" };
						}

						yield {
							event: "thinking_process",
							data: sanitizeThinkingData(thinkingData),
						};
					} else if (typedEvent.status.state === "completed") {
						const texts = typedEvent.status.message?.parts
							.filter((part) => part.kind === "text")
							.map((part: TextPart) => part.text)
							.join("\n");
						if (texts) {
							finalText.push(texts);
							yield {
								event: "text_chunk",
								data: { delta: texts },
							};
						}
					}
				} else if (event.kind === "message") {
					const msg = event as Message;
					if (msg.taskId && msg.taskId !== this.a2aTasks.get(key)) {
						this.a2aTasks.set(key, msg.taskId);
					}
				} else if (event.kind === "task") {
					const task = event as Task;
					if (task.id !== this.a2aTasks.get(key)) {
						this.a2aTasks.set(key, task.id);
					}
					failIfTerminal(task.status);
				} else {
					loggers.a2a.warn("Received unknown event structure from stream:", {
						event,
					});
				}
			}
		} finally {
			signal?.removeEventListener("abort", stop);
			controller.abort();
		}

		return `[Bot Called A2A Tool ${toolName}]\n${finalText.join("\n")}`;
	}

	/**
	 * Sends a message through the connector, retrying once on communication
	 * failure (network error, stream timeout, connection reset). A failed
	 * attempt may have left a broken task mapping for the thread, so it is
	 * dropped to let the retry start a fresh task.
	 *
	 * Retries ONLY when the failed attempt delivered no events: once the
	 * consumer has seen output, the remote agent is already executing, and
	 * re-sending would both run the task twice and replay the delivered
	 * events. A task the remote agent ended as failed/rejected/canceled is
	 * not retried. Throws the last error when no (further) attempt is allowed.
	 */
	private async *sendWithRetry(
		connector: A2AConnector,
		toolName: string,
		query: string,
		threadId: string,
		metadata?: Record<string, unknown>,
		signal?: AbortSignal,
	): AsyncGenerator<StreamEvent, string, unknown> {
		let lastError: unknown;
		for (let attempt = 1; attempt <= A2AModule.MAX_SEND_ATTEMPTS; attempt++) {
			let yielded = false;
			let ended = false;
			const stream = this.sendMessageToConnector(
				connector,
				toolName,
				query,
				threadId,
				metadata,
				signal,
			);
			try {
				let step = await stream.next();
				while (!step.done) {
					yielded = true;
					yield step.value;
					step = await stream.next();
				}
				ended = true;
				return step.value;
			} catch (error) {
				lastError = error;
				// The caller stopped: not a failure to log, and never retried.
				if (signal?.aborted) throw error;
				const { message, stack } = describeA2AError(error);
				loggers.a2a.error(
					`Error communicating with agent (attempt ${attempt}/${A2AModule.MAX_SEND_ATTEMPTS}):`,
					{ toolName, threadId, error: message, stack },
				);
				if (yielded || error instanceof A2ATaskFailedError) throw error;
			} finally {
				// Error or early close by the consumer: the task id is stale.
				if (!ended)
					this.a2aTasks.delete(this.taskKey(connector.name, threadId));
				await stream.return?.("");
			}
		}
		throw lastError;
	}

	public async *sendTask(params: {
		connectorName: string;
		message: string;
		threadId: string;
		metadata?: Record<string, unknown>;
		/** Aborting it stops the request; the receiver cancels the task. */
		signal?: AbortSignal;
	}): AsyncGenerator<StreamEvent, string, unknown> {
		const connector = this.a2aConnectors.get(params.connectorName);
		if (!connector) {
			loggers.a2a.error("Unknown agent connector:", {
				connectorName: params.connectorName,
			});
			throw new Error(`Unknown A2A agent connector "${params.connectorName}"`);
		}

		// No catch: after the retry is exhausted the error propagates, so
		// callers (e.g. workflow tasks) record a real failure instead of
		// mistaking the error text for a completed result.
		return yield* this.sendWithRetry(
			connector,
			params.connectorName,
			params.message,
			params.threadId,
			params.metadata,
			params.signal,
		);
	}

	/**
	 * Executes an A2A tool by sending a message to the remote agent.
	 *
	 * Handles streaming responses, maintains session state, and extracts
	 * text content from various event types in the response stream.
	 *
	 * @param tool - The A2ATool instance to use
	 * @param query - The message to send to the agent
	 * @param threadId - The session identifier for context tracking
	 * @param signal - Aborting it stops the request; the receiver cancels the task
	 * @yields StreamEvent objects for intermediate events
	 * @returns Final text response from the agent
	 */
	public async *useTool(
		tool: ConnectorTool,
		query: string,
		threadId: string,
		signal?: AbortSignal,
	): AsyncGenerator<StreamEvent, string, unknown> {
		const connector = this.a2aConnectors.get(tool.connectorName);
		if (!connector) {
			loggers.a2a.error("Unknown agent:", { tool });
			throw new Error(`Unknown A2A agent connector "${tool.connectorName}"`);
		}

		// Throws once the retry is exhausted, so the tool loop can tell a
		// failure from an answer: it reports the error to the model as an
		// error result and lets the model ask again.
		return yield* this.sendWithRetry(
			connector,
			tool.toolName,
			query,
			threadId,
			undefined,
			signal,
		);
	}
}

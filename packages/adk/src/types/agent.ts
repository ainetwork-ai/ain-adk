import type { StatusCodes } from "http-status-codes";
import type { ThreadObject, TriggeredIntent } from "./memory";
import type { ContextMessage } from "./model-context";
import type { StreamEvent } from "./stream";

export type IntentFallbackContext = {
	triggeredIntent: TriggeredIntent;
	thread: ThreadObject;
	history: ContextMessage[];
	/** Aborted when the client goes away; a host executor may stop early. */
	signal?: AbortSignal;
};

export type OnIntentFallback = (
	context: IntentFallbackContext,
) => AsyncGenerator<StreamEvent> | undefined;

/** Host-controlled fulfillment for matched intents, inside the normal ADK query lifecycle. */
export type OnIntentFulfill = (
	context: IntentFallbackContext,
) => AsyncGenerator<StreamEvent> | undefined;

/**
 * Agent manifest containing essential metadata and configuration.
 *
 * The manifest defines the agent's identity, version, and optional configuration
 * such as the public URL for A2A protocol support and custom prompts.
 *
 * @example
 * ```typescript
 * const manifest: AinAgentManifest = {
 *   name: "CustomerSupportAgent",
 *   description: "AI agent for handling customer support queries",
 *   version: "1.0.0",
 *   url: "https://api.example.com/agent",
 *   prompts: {
 *     system: "You are a helpful customer support assistant.",
 *     agent: "Always be polite and provide detailed solutions."
 *   }
 * };
 * ```
 */
export type AinAgentManifest = {
	/** Unique name identifier for the agent */
	name: string;
	/** Human-readable description of the agent's purpose and capabilities */
	description: string;
	/** Optional public URL for A2A protocol discovery and communication */
	url?: string;
};

export class AinHttpError extends Error {
	public status?: StatusCodes;
	public code?: string;

	constructor(status: StatusCodes, message: string, code?: string) {
		super(message);
		this.status = status;
		this.code = code;
	}
}

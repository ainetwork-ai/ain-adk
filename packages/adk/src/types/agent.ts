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

/**
 * How the `/a2a` endpoint accepts requests. Without it, `/a2a` is not mounted.
 *
 * - `{ auth: "wallet", trustedAgents }`: requests must carry a token signed by
 *   one of the listed agent addresses; the signer is the thread owner.
 * - `{ auth: "none" }`: no verification; the caller-supplied identity
 *   (`metadata.agentId`) is trusted. Only for a network you trust.
 */
export type A2AOptions =
	| { auth: "none" }
	| {
			auth: "wallet";
			/** Addresses (0x + 40 hex, any casing) allowed to call this agent. */
			trustedAgents: string[];
	  };

const AIN_HTTP_ERROR = Symbol.for("@ainetwork/adk.AinHttpError");

/**
 * An error thrown on purpose for the client: its message is shown to the
 * caller at any status, so it must not carry internal detail.
 */
export class AinHttpError extends Error {
	public status?: StatusCodes;
	readonly [AIN_HTTP_ERROR] = true;

	constructor(status: StatusCodes, message: string) {
		super(message);
		this.status = status;
	}
}

/**
 * `instanceof AinHttpError` that also holds when the error comes from the
 * package's other build (ESM vs CommonJS) loaded in the same process.
 */
export const isAinHttpError = (error: unknown): error is AinHttpError =>
	typeof error === "object" &&
	error !== null &&
	(error as Record<symbol, unknown>)[AIN_HTTP_ERROR] === true;

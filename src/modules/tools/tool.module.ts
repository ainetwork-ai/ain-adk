import type { ArtifactDownloadResult } from "@/types/artifact.js";
import {
	CONNECTOR_PROTOCOL_TYPE,
	type ConnectorTool,
} from "@/types/connector.js";
import type { StreamEvent } from "@/types/stream.js";
import { loggers } from "@/utils/logger.js";
import { withAdkThinkingArg } from "@/utils/tool-args.js";
import {
	storeToolOutputs,
	type ToolOutputContext,
} from "@/utils/tool-output.js";

const TOOL_NAME = /^[A-Za-z0-9_-]{1,64}$/;
const CONNECTOR_NAME = "function";

/** What a function tool knows about the call it is serving. */
export type FunctionToolContext = {
	/** The authenticated user the query runs for. Scope every lookup to it. */
	userId?: string;
	threadId?: string;
	/**
	 * Opens a stored file the requesting user may read (ownership checked).
	 * Undefined when the agent has no artifact storage.
	 */
	openArtifact?: (artifactId: string) => Promise<ArtifactDownloadResult>;
};

/**
 * A tool implemented as a function in the agent's own process: a retriever
 * (RAG), a query over a stored file, a call into an internal SDK.
 */
export type FunctionTool = {
	/** Name the model calls; letters, digits, `_` and `-`, up to 64 chars. */
	name: string;
	/** Tells the model what the tool does and when to use it. */
	description: string;
	/** JSON Schema of the arguments object. No arguments when omitted. */
	inputSchema?: Record<string, unknown>;
	/**
	 * Runs the tool. A string result is passed on as is, anything else as
	 * JSON. Throwing reports the error to the model as the tool result.
	 */
	handler: (
		args: Record<string, unknown>,
		context: FunctionToolContext,
	) => unknown | Promise<unknown>;
};

/**
 * Registry of in-process tools, offered to the model alongside MCP and A2A
 * tools. Use MCP for tools that live in another process or service; use this
 * for code that must run inside the agent, with the caller's identity.
 *
 * Handlers run with the agent's full privileges and no isolation: register
 * only code you trust, at startup, never from request input.
 */
export class ToolModule {
	private tools = new Map<string, FunctionTool>();

	addTool(...tools: FunctionTool[]): void {
		for (const tool of tools) {
			if (!TOOL_NAME.test(tool.name)) {
				throw new Error(`Invalid tool name: ${tool.name}`);
			}
			if (this.tools.has(tool.name)) {
				throw new Error(`Tool already registered: ${tool.name}`);
			}
			this.tools.set(tool.name, tool);
		}
	}

	getTools(prompt: string): ConnectorTool[] {
		return [...this.tools.values()].map((tool) => ({
			toolName: tool.name,
			connectorName: CONNECTOR_NAME,
			protocol: CONNECTOR_PROTOCOL_TYPE.FUNCTION,
			description: tool.description,
			inputSchema: withAdkThinkingArg(tool.inputSchema, prompt),
		}));
	}

	/**
	 * Runs a registered tool. Its result takes the same path as an MCP tool
	 * result: an oversized one is saved as a file and attached to the answer.
	 */
	async *useTool(
		tool: ConnectorTool,
		args: Record<string, unknown> = {},
		context: FunctionToolContext & ToolOutputContext = {},
	): AsyncGenerator<StreamEvent, string, unknown> {
		const { toolName } = tool;
		const header = `[Bot Called Tool ${toolName} with args ${JSON.stringify(args)}]\n`;
		try {
			const registered = this.tools.get(toolName);
			if (!registered) {
				throw new Error(`Invalid function tool ${toolName}`);
			}
			const { storeArtifacts: _storeArtifacts, ...handlerContext } = context;
			const result = await registered.handler(args, handlerContext);
			const text =
				typeof result === "string" ? result : JSON.stringify(result ?? null);
			const { content, events } = await storeToolOutputs(
				toolName,
				[{ type: "text", text }],
				context,
			);
			for (const event of events) {
				yield event;
			}
			return header + JSON.stringify(content, null, 2);
		} catch (error) {
			loggers.agent.error("Function tool failed", { toolName, error });
			return header + (error instanceof Error ? error.message : String(error));
		}
	}
}

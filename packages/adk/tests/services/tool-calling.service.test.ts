import { setManifest } from "@/config/manifest";
import type { A2AModule, MCPModule, ModelModule } from "@/modules";
import type { BaseModel } from "@/modules/models/base.model";
import {
	MAX_A2A_CALLS_PER_AGENT,
	MAX_A2A_FAILURES_PER_AGENT,
	MAX_TOOL_ITERATIONS,
	ToolCallingService,
} from "@/services/tool-calling.service";
import {
	CONNECTOR_PROTOCOL_TYPE,
	type ConnectorTool,
} from "@/types/connector";
import { ThreadType, type ThreadObject } from "@/types/memory";
import type {
	AssembledToolCall,
	LLMStream,
	StreamChunk,
	StreamEvent,
} from "@/types/stream";
import { loggers } from "@/utils/logger";

type AnyModel = BaseModel<unknown, unknown>;

function streamOf(chunks: StreamChunk[]): LLMStream {
	return {
		[Symbol.asyncIterator]() {
			let i = 0;
			return {
				async next(): Promise<IteratorResult<StreamChunk>> {
					if (i >= chunks.length) return { done: true, value: undefined };
					return { done: false, value: chunks[i++] };
				},
			};
		},
	};
}

function textChunk(content: string): StreamChunk {
	return { delta: { content } };
}

function toolCallChunk(
	index: number,
	id: string,
	name: string,
	argsJson: string,
): StreamChunk {
	return {
		delta: {
			tool_calls: [
				{
					index,
					id,
					type: "function",
					function: { name, arguments: argsJson },
				},
			],
		},
	};
}

function makeModel(streams: LLMStream[]): jest.Mocked<AnyModel> {
	let call = 0;
	const model = {
		generateMessages: jest.fn(() => []),
		convertToolsToFunctions: jest.fn(() => []),
		fetchStreamWithContextMessage: jest.fn(async () => {
			const s = streams[call];
			call += 1;
			if (!s) {
				throw new Error(
					`fetchStreamWithContextMessage called more times (${call}) than streams provided (${streams.length})`,
				);
			}
			return s;
		}),
		appendAssistantToolCallTurn: jest.fn(),
		appendToolResult: jest.fn(),
		fetch: jest.fn(),
		fetchWithContextMessage: jest.fn(),
	} as unknown as jest.Mocked<AnyModel>;
	return model;
}

function makeModelModule(model: AnyModel): ModelModule {
	return {
		getModel: () => model,
		getModelOptions: () => ({}),
	} as unknown as ModelModule;
}

function makeThread(): ThreadObject {
	return {
		userId: "user-1",
		threadId: "thread-1",
		type: ThreadType.CHAT,
		title: "Test",
		messages: [],
	};
}

function mcpTool(name: string): ConnectorTool {
	return {
		toolName: name,
		connectorName: "mcp-connector",
		protocol: CONNECTOR_PROTOCOL_TYPE.MCP,
		description: name,
		inputSchema: { type: "object" },
	};
}

function a2aTool(name: string): ConnectorTool {
	return {
		toolName: name,
		connectorName: `${name}-connector`,
		protocol: CONNECTOR_PROTOCOL_TYPE.A2A,
		description: name,
		inputSchema: { type: "object" },
	};
}

function deferred<T = void>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((r) => {
		resolve = r;
	});
	return { promise, resolve };
}

const flush = () => new Promise((r) => setImmediate(r));

/** A2A fake whose calls each wait on a gate the test opens by hand. */
function gatedA2A() {
	const started: string[] = [];
	const gates: Array<ReturnType<typeof deferred>> = [];
	const a2a = {
		useTool: jest.fn(async function* (_tool: ConnectorTool, request: string) {
			started.push(request);
			const gate = deferred();
			gates.push(gate);
			await gate.promise;
			return `answer:${request}`;
		}),
	} as unknown as A2AModule;
	return { a2a, started, gates };
}

async function drain<TYield, TReturn>(
	gen: AsyncGenerator<TYield, TReturn, unknown>,
): Promise<{ events: TYield[]; result: TReturn }> {
	const events: TYield[] = [];
	let next = await gen.next();
	while (!next.done) {
		events.push(next.value);
		next = await gen.next();
	}
	return { events, result: next.value };
}

beforeAll(() => {
	setManifest({
		name: "TestAgent",
		description: "test",
	});
});

describe("ToolCallingService", () => {
	it("returns without pushing assistant turn when no tool calls are emitted", async () => {
		const model = makeModel([streamOf([textChunk("hello "), textChunk("world")])]);
		const svc = new ToolCallingService(makeModelModule(model));
		const messages: unknown[] = [];

		const { events, result } = await drain(
			svc.run({
				messages,
				tools: [],
				query: "hi",
				thread: makeThread(),
			}),
		);

		expect(result.toolCallsExecuted).toBe(0);
		expect(events).toEqual([
			{ event: "text_chunk", data: { delta: "hello " } },
			{ event: "text_chunk", data: { delta: "world" } },
		]);
		expect(model.appendAssistantToolCallTurn).not.toHaveBeenCalled();
		expect(model.appendToolResult).not.toHaveBeenCalled();
	});

	it("pushes a single assistant tool-call turn and a matching tool result", async () => {
		const model = makeModel([
			streamOf([toolCallChunk(0, "call_1", "search", '{"q":"foo"}')]),
			streamOf([textChunk("final answer")]),
		]);
		const mcp = {
			useTool: jest.fn(async function* () { return "mcp result"; }),
		} as unknown as MCPModule;
		const svc = new ToolCallingService(makeModelModule(model), undefined, mcp);
		const messages: unknown[] = [];

		const { result } = await drain(
			svc.run({
				messages,
				tools: [mcpTool("search")],
				query: "q",
				thread: makeThread(),
			}),
		);

		expect(result.toolCallsExecuted).toBe(1);
		expect(model.appendAssistantToolCallTurn).toHaveBeenCalledTimes(1);
		expect(model.appendAssistantToolCallTurn).toHaveBeenCalledWith(messages, {
			content: null,
			toolCalls: [
				{
					id: "call_1",
					type: "function",
					function: { name: "search", arguments: '{"q":"foo"}' },
				},
			] satisfies AssembledToolCall[],
		});
		expect(model.appendToolResult).toHaveBeenCalledTimes(1);
		expect(model.appendToolResult).toHaveBeenCalledWith(messages, {
			toolCallId: "call_1",
			toolName: "search",
			content: "mcp result",
		});
		expect(mcp.useTool).toHaveBeenCalledTimes(1);
	});

	it("preserves streamed text alongside tool calls in the assistant turn", async () => {
		const model = makeModel([
			streamOf([
				textChunk("Let me check. "),
				toolCallChunk(0, "call_a", "search", '{"q":"x"}'),
			]),
			streamOf([textChunk("done")]),
		]);
		const mcp = {
			useTool: jest.fn(async function* () { return "ok"; }),
		} as unknown as MCPModule;
		const svc = new ToolCallingService(makeModelModule(model), undefined, mcp);

		await drain(
			svc.run({
				messages: [],
				tools: [mcpTool("search")],
				query: "q",
				thread: makeThread(),
			}),
		);

		expect(model.appendAssistantToolCallTurn).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({ content: "Let me check. " }),
		);
	});

	it("pushes one tool result per tool call in the same round, matched by id", async () => {
		const model = makeModel([
			streamOf([
				toolCallChunk(0, "id_a", "search", '{"q":"a"}'),
				toolCallChunk(1, "id_b", "lookup", '{"k":"b"}'),
			]),
			streamOf([textChunk("aggregated")]),
		]);
		const mcp = {
			useTool: jest.fn(async function* (tool: ConnectorTool) { return `result:${tool.toolName}`; }),
		} as unknown as MCPModule;
		const svc = new ToolCallingService(makeModelModule(model), undefined, mcp);

		const { result } = await drain(
			svc.run({
				messages: [],
				tools: [mcpTool("search"), mcpTool("lookup")],
				query: "q",
				thread: makeThread(),
			}),
		);

		expect(result.toolCallsExecuted).toBe(2);
		expect(model.appendAssistantToolCallTurn).toHaveBeenCalledTimes(1);
		expect(model.appendToolResult).toHaveBeenCalledTimes(2);
		expect(model.appendToolResult).toHaveBeenNthCalledWith(1, expect.anything(), {
			toolCallId: "id_a",
			toolName: "search",
			content: "result:search",
		});
		expect(model.appendToolResult).toHaveBeenNthCalledWith(2, expect.anything(), {
			toolCallId: "id_b",
			toolName: "lookup",
			content: "result:lookup",
		});
	});

	it("pushes an isError tool result and skips dispatch when arguments are invalid JSON", async () => {
		const model = makeModel([
			streamOf([toolCallChunk(0, "call_bad", "search", "{not json")]),
			streamOf([textChunk("fallback")]),
		]);
		const mcp = {
			useTool: jest.fn(),
		} as unknown as MCPModule;
		const svc = new ToolCallingService(makeModelModule(model), undefined, mcp);

		await drain(
			svc.run({
				messages: [],
				tools: [mcpTool("search")],
				query: "q",
				thread: makeThread(),
			}),
		);

		expect(mcp.useTool).not.toHaveBeenCalled();
		expect(model.appendToolResult).toHaveBeenCalledWith(expect.anything(), {
			toolCallId: "call_bad",
			toolName: "search",
			content: expect.stringContaining("Invalid tool arguments JSON"),
			isError: true,
		});
	});

	it("pushes an isError tool result when the model calls an unknown tool", async () => {
		const model = makeModel([
			streamOf([toolCallChunk(0, "call_x", "doesNotExist", "{}")]),
			streamOf([textChunk("done")]),
		]);
		const mcp = {
			useTool: jest.fn(),
		} as unknown as MCPModule;
		const svc = new ToolCallingService(makeModelModule(model), undefined, mcp);

		await drain(
			svc.run({
				messages: [],
				tools: [mcpTool("search")],
				query: "q",
				thread: makeThread(),
			}),
		);

		expect(mcp.useTool).not.toHaveBeenCalled();
		expect(model.appendToolResult).toHaveBeenCalledWith(expect.anything(), {
			toolCallId: "call_x",
			toolName: "doesNotExist",
			content: expect.stringContaining("not available"),
			isError: true,
		});
	});

	it("stops the loop at MAX_TOOL_ITERATIONS when the model keeps issuing tool calls", async () => {
		const looping: LLMStream[] = Array.from(
			{ length: MAX_TOOL_ITERATIONS + 5 },
			(_, i) =>
				streamOf([toolCallChunk(0, `call_${i}`, "search", '{"q":"x"}')]),
		);
		const model = makeModel(looping);
		const mcp = {
			useTool: jest.fn(async function* () { return "x"; }),
		} as unknown as MCPModule;
		const svc = new ToolCallingService(makeModelModule(model), undefined, mcp);

		const { result } = await drain(
			svc.run({
				messages: [],
				tools: [mcpTool("search")],
				query: "q",
				thread: makeThread(),
			}),
		);

		// MAX_TOOL_ITERATIONS loop calls + one final tool-less answer call
		expect(model.fetchStreamWithContextMessage).toHaveBeenCalledTimes(
			MAX_TOOL_ITERATIONS + 1,
		);
		expect(model.appendAssistantToolCallTurn).toHaveBeenCalledTimes(
			MAX_TOOL_ITERATIONS,
		);
		expect(result.toolCallsExecuted).toBe(MAX_TOOL_ITERATIONS);
	});

	it("answers without tools after reaching the iteration cap", async () => {
		const model = makeModel([
			...Array.from({ length: MAX_TOOL_ITERATIONS }, (_, i) =>
				streamOf([toolCallChunk(0, `call_${i}`, "search", '{"q":"x"}')]),
			),
			streamOf([textChunk("마무리 답변")]),
		]);
		(model.convertToolsToFunctions as jest.Mock).mockReturnValue([
			{ name: "search" },
		]);
		const mcp = {
			useTool: jest.fn(async function* () { return "x"; }),
		} as unknown as MCPModule;
		const svc = new ToolCallingService(makeModelModule(model), undefined, mcp);

		const { events } = await drain(
			svc.run({
				messages: [],
				tools: [mcpTool("search")],
				query: "q",
				thread: makeThread(),
			}),
		);

		const calls = (model.fetchStreamWithContextMessage as jest.Mock).mock.calls;
		expect(calls).toHaveLength(MAX_TOOL_ITERATIONS + 1);
		expect(calls[MAX_TOOL_ITERATIONS - 1][1]).toEqual([{ name: "search" }]);
		expect(calls[MAX_TOOL_ITERATIONS][1]).toEqual([]);
		expect(events.at(-1)).toEqual({
			event: "text_chunk",
			data: { delta: "마무리 답변" },
		});
	});

	it("passes the abort signal to the model call", async () => {
		const model = makeModel([streamOf([textChunk("hi")])]);
		const svc = new ToolCallingService(makeModelModule(model));
		const controller = new AbortController();

		await drain(
			svc.run({
				messages: [],
				tools: [],
				query: "q",
				thread: makeThread(),
				signal: controller.signal,
			}),
		);

		const calls = (model.fetchStreamWithContextMessage as jest.Mock).mock.calls;
		expect(calls[0][2].signal).toBe(controller.signal);
	});

	it("stops without another model call when aborted during tool execution", async () => {
		const model = makeModel([
			streamOf([toolCallChunk(0, "call_1", "search", "{}")]),
			streamOf([textChunk("should not be fetched")]),
		]);
		const controller = new AbortController();
		const mcp = {
			useTool: jest.fn(async function* () {
				controller.abort();
				return "x";
			}),
		} as unknown as MCPModule;
		const svc = new ToolCallingService(makeModelModule(model), undefined, mcp);

		const { events } = await drain(
			svc.run({
				messages: [],
				tools: [mcpTool("search")],
				query: "q",
				thread: makeThread(),
				signal: controller.signal,
			}),
		);

		expect(model.fetchStreamWithContextMessage).toHaveBeenCalledTimes(1);
		expect(events.some((e) => e.event === "text_chunk")).toBe(false);
	});

	it("neither announces nor counts tools when aborted before they run", async () => {
		const controller = new AbortController();
		const toolTurn = streamOf([toolCallChunk(0, "call_1", "search", "{}")]);
		const abortingTurn: LLMStream = {
			[Symbol.asyncIterator]() {
				const it = toolTurn[Symbol.asyncIterator]();
				return {
					async next() {
						const r = await it.next();
						if (r.done) controller.abort();
						return r;
					},
				};
			},
		};
		const model = makeModel([abortingTurn]);
		const mcp = { useTool: jest.fn() } as unknown as MCPModule;
		const svc = new ToolCallingService(makeModelModule(model), undefined, mcp);

		const { events, result } = await drain(
			svc.run({
				messages: [],
				tools: [mcpTool("search")],
				query: "q",
				thread: makeThread(),
				signal: controller.signal,
			}),
		);

		expect(events.some((e) => e.event === "thinking_process")).toBe(false);
		expect(result.toolCallsExecuted).toBe(0);
		expect(mcp.useTool).not.toHaveBeenCalled();
	});

	it("downgrades toolChoice from 'required' to 'auto' after the first round", async () => {
		const model = makeModel([
			streamOf([toolCallChunk(0, "call_1", "search", "{}")]),
			streamOf([textChunk("done")]),
		]);
		// "required" only takes effect when functions.length > 0
		(model.convertToolsToFunctions as jest.Mock).mockReturnValue([
			{ name: "search" },
		]);
		const mcp = {
			useTool: jest.fn(async function* () { return "ok"; }),
		} as unknown as MCPModule;
		const svc = new ToolCallingService(makeModelModule(model), undefined, mcp);

		await drain(
			svc.run({
				messages: [],
				tools: [mcpTool("search")],
				query: "q",
				thread: makeThread(),
				toolChoice: "required",
			}),
		);

		const calls = (model.fetchStreamWithContextMessage as jest.Mock).mock.calls;
		expect(calls[0][2]).toMatchObject({ toolChoice: "required" });
		expect(calls[1][2]).toMatchObject({ toolChoice: "auto" });
	});

	it("invokes appendAssistantToolCallTurn before any appendToolResult call", async () => {
		const order: string[] = [];
		const model = makeModel([
			streamOf([toolCallChunk(0, "id_a", "search", "{}")]),
			streamOf([textChunk("done")]),
		]);
		(model.appendAssistantToolCallTurn as jest.Mock).mockImplementation(() => {
			order.push("assistant");
		});
		(model.appendToolResult as jest.Mock).mockImplementation(() => {
			order.push("tool");
		});
		const mcp = {
			useTool: jest.fn(async function* () { return "ok"; }),
		} as unknown as MCPModule;
		const svc = new ToolCallingService(makeModelModule(model), undefined, mcp);

		await drain(
			svc.run({
				messages: [],
				tools: [mcpTool("search")],
				query: "q",
				thread: makeThread(),
			}),
		);

		expect(order).toEqual(["assistant", "tool"]);
	});

	it("yields a thinking_process event before each successful tool dispatch", async () => {
		const model = makeModel([
			streamOf([toolCallChunk(0, "id_a", "search", "{}")]),
			streamOf([textChunk("done")]),
		]);
		const mcp = {
			useTool: jest.fn(async function* () { return "ok"; }),
		} as unknown as MCPModule;
		const svc = new ToolCallingService(makeModelModule(model), undefined, mcp);

		const { events } = await drain(
			svc.run({
				messages: [],
				tools: [mcpTool("search")],
				query: "q",
				thread: makeThread(),
			}),
		);

		const thinking = events.filter(
			(e): e is Extract<StreamEvent, { event: "thinking_process" }> =>
				e.event === "thinking_process",
		);
		expect(thinking).toHaveLength(1);
		expect(thinking[0].data.title).toContain("search");
	});

	it("ends quietly when aborted while the model stream is in flight", async () => {
		const controller = new AbortController();
		const rejecting: LLMStream = {
			[Symbol.asyncIterator]() {
				return {
					async next(): Promise<IteratorResult<StreamChunk>> {
						controller.abort();
						throw new DOMException("This operation was aborted", "AbortError");
					},
				};
			},
		};
		const model = makeModel([rejecting]);
		const svc = new ToolCallingService(makeModelModule(model));

		const { events, result } = await drain(
			svc.run({
				messages: [],
				tools: [],
				query: "q",
				thread: makeThread(),
				signal: controller.signal,
			}),
		);

		expect(events).toEqual([]);
		expect(result.toolCallsExecuted).toBe(0);
	});

	it("ends quietly when the model request itself rejects after abort", async () => {
		const controller = new AbortController();
		const model = makeModel([]);
		(model.fetchStreamWithContextMessage as jest.Mock).mockImplementation(
			async () => {
				controller.abort();
				throw new DOMException("This operation was aborted", "AbortError");
			},
		);
		const svc = new ToolCallingService(makeModelModule(model));

		await expect(
			drain(
				svc.run({
					messages: [],
					tools: [],
					query: "q",
					thread: makeThread(),
					signal: controller.signal,
				}),
			),
		).resolves.toEqual({ events: [], result: { toolCallsExecuted: 0 } });
	});

	it("still propagates a model error when not aborted", async () => {
		const model = makeModel([]);
		(model.fetchStreamWithContextMessage as jest.Mock).mockRejectedValue(
			new Error("rate limited"),
		);
		const svc = new ToolCallingService(makeModelModule(model));

		await expect(
			drain(
				svc.run({
					messages: [],
					tools: [],
					query: "q",
					thread: makeThread(),
					signal: new AbortController().signal,
				}),
			),
		).rejects.toThrow("rate limited");
	});

	describe("concurrent execution and A2A requests", () => {
		const a2aCall = (index: number, id: string, name: string, request?: string) =>
			toolCallChunk(
				index,
				id,
				name,
				JSON.stringify(request === undefined ? {} : { request }),
			);

		it("runs MCP calls of one turn concurrently", async () => {
			const model = makeModel([
				streamOf([
					toolCallChunk(0, "id_a", "a", "{}"),
					toolCallChunk(1, "id_b", "b", "{}"),
				]),
				streamOf([textChunk("done")]),
			]);
			const log: string[] = [];
			const gates = { a: deferred<string>(), b: deferred<string>() };
			const mcp = {
				useTool: jest.fn(async function* (tool: ConnectorTool) {
					const name = tool.toolName as "a" | "b";
					log.push(`start:${name}`);
					const result = await gates[name].promise;
					log.push(`end:${name}`);
					return result;
				}),
			} as unknown as MCPModule;
			const svc = new ToolCallingService(makeModelModule(model), undefined, mcp);

			const done = drain(
				svc.run({
					messages: [],
					tools: [mcpTool("a"), mcpTool("b")],
					query: "q",
					thread: makeThread(),
				}),
			);
			await flush();
			expect(log).toEqual(["start:a", "start:b"]);
			gates.a.resolve("ra");
			gates.b.resolve("rb");
			await done;
			expect(log).toEqual(["start:a", "start:b", "end:a", "end:b"]);
		});

		it("appends tool results in call order regardless of completion order", async () => {
			const model = makeModel([
				streamOf([
					toolCallChunk(0, "id_slow", "slow", "{}"),
					toolCallChunk(1, "id_fast", "fast", "{}"),
				]),
				streamOf([textChunk("done")]),
			]);
			const completed: string[] = [];
			const slowGate = deferred();
			const mcp = {
				useTool: jest.fn(async function* (tool: ConnectorTool) {
					if (tool.toolName === "slow") await slowGate.promise;
					completed.push(tool.toolName);
					return `result:${tool.toolName}`;
				}),
			} as unknown as MCPModule;
			const svc = new ToolCallingService(makeModelModule(model), undefined, mcp);

			const done = drain(
				svc.run({
					messages: [],
					tools: [mcpTool("slow"), mcpTool("fast")],
					query: "q",
					thread: makeThread(),
				}),
			);
			await flush();
			slowGate.resolve();
			await done;

			expect(completed).toEqual(["fast", "slow"]);
			const ids = (model.appendToolResult as jest.Mock).mock.calls.map(
				(call) => call[1].toolCallId,
			);
			expect(ids).toEqual(["id_slow", "id_fast"]);
		});

		it("a throwing tool gets an error result and the others still complete", async () => {
			const model = makeModel([
				streamOf([
					toolCallChunk(0, "id_ok1", "ok1", "{}"),
					toolCallChunk(1, "id_bad", "bad", "{}"),
					toolCallChunk(2, "id_ok2", "ok2", "{}"),
				]),
				streamOf([textChunk("done")]),
			]);
			const logError = jest
				.spyOn(loggers.intent, "error")
				.mockImplementation(() => loggers.intent);
			const mcp = {
				useTool: jest.fn(async function* (tool: ConnectorTool) {
					if (tool.toolName === "bad") throw new Error("exploded");
					return `result:${tool.toolName}`;
				}),
			} as unknown as MCPModule;
			const svc = new ToolCallingService(makeModelModule(model), undefined, mcp);

			await drain(
				svc.run({
					messages: [],
					tools: [mcpTool("ok1"), mcpTool("bad"), mcpTool("ok2")],
					query: "q",
					thread: makeThread(),
				}),
			);

			const results = (model.appendToolResult as jest.Mock).mock.calls.map(
				(call) => call[1],
			);
			expect(results).toEqual([
				{ toolCallId: "id_ok1", toolName: "ok1", content: "result:ok1" },
				{
					toolCallId: "id_bad",
					toolName: "bad",
					content: expect.stringContaining("exploded"),
					isError: true,
				},
				{ toolCallId: "id_ok2", toolName: "ok2", content: "result:ok2" },
			]);
			expect(logError).toHaveBeenCalledTimes(1);
			logError.mockRestore();
		});

		it("emits every tool's thinking_process before any tool output", async () => {
			const model = makeModel([
				streamOf([
					a2aCall(0, "id_x", "agentX", "x?"),
					a2aCall(1, "id_y", "agentY", "y?"),
				]),
				streamOf([textChunk("done")]),
			]);
			const a2a = {
				useTool: jest.fn(async function* (tool: ConnectorTool) {
					yield {
						event: "thinking_process",
						data: { title: `inner:${tool.toolName}`, description: "" },
					} as StreamEvent;
					return "ok";
				}),
			} as unknown as A2AModule;
			const svc = new ToolCallingService(makeModelModule(model), a2a);

			const { events } = await drain(
				svc.run({
					messages: [],
					tools: [a2aTool("agentX"), a2aTool("agentY")],
					query: "q",
					thread: makeThread(),
				}),
			);

			const titles = events
				.filter(
					(e): e is Extract<StreamEvent, { event: "thinking_process" }> =>
						e.event === "thinking_process",
				)
				.map((e) => e.data.title);
			expect(titles).toHaveLength(4);
			expect(titles[0]).toContain("실행: agentX");
			expect(titles[1]).toContain("실행: agentY");
			expect(titles.slice(2).sort()).toEqual(["inner:agentX", "inner:agentY"]);
		});

		it("sends the model-written request to the A2A agent", async () => {
			const model = makeModel([
				streamOf([a2aCall(0, "id_x", "agentX", "3월 매출을 알려줘")]),
				streamOf([textChunk("done")]),
			]);
			const { a2a, gates } = gatedA2A();
			const svc = new ToolCallingService(makeModelModule(model), a2a);

			const done = drain(
				svc.run({
					messages: [],
					tools: [a2aTool("agentX")],
					query: "user query",
					thread: makeThread(),
				}),
			);
			await flush();
			gates[0].resolve();
			await done;

			expect((a2a.useTool as jest.Mock).mock.calls[0][1]).toBe(
				"3월 매출을 알려줘",
			);
		});

		it("falls back to the user query when request is empty", async () => {
			const model = makeModel([
				streamOf([a2aCall(0, "id_x", "agentX", "  ")]),
				streamOf([textChunk("done")]),
			]);
			const { a2a, gates } = gatedA2A();
			const svc = new ToolCallingService(makeModelModule(model), a2a);

			const done = drain(
				svc.run({
					messages: [],
					tools: [a2aTool("agentX")],
					query: "user query",
					thread: makeThread(),
				}),
			);
			await flush();
			gates[0].resolve();
			await done;

			expect((a2a.useTool as jest.Mock).mock.calls[0][1]).toBe("user query");
		});

		it("two A2A calls to different agents run concurrently", async () => {
			const model = makeModel([
				streamOf([
					a2aCall(0, "id_x", "agentX", "x?"),
					a2aCall(1, "id_y", "agentY", "y?"),
				]),
				streamOf([textChunk("done")]),
			]);
			const { a2a, started, gates } = gatedA2A();
			const svc = new ToolCallingService(makeModelModule(model), a2a);

			const done = drain(
				svc.run({
					messages: [],
					tools: [a2aTool("agentX"), a2aTool("agentY")],
					query: "q",
					thread: makeThread(),
				}),
			);
			await flush();
			expect(started).toEqual(["x?", "y?"]);
			for (const gate of gates) gate.resolve();
			await done;
		});

		it("two A2A calls to the same agent in one turn run one after another", async () => {
			const model = makeModel([
				streamOf([
					a2aCall(0, "id_1", "agentX", "first"),
					a2aCall(1, "id_2", "agentX", "second"),
				]),
				streamOf([textChunk("done")]),
			]);
			const { a2a, started, gates } = gatedA2A();
			const svc = new ToolCallingService(makeModelModule(model), a2a);

			const done = drain(
				svc.run({
					messages: [],
					tools: [a2aTool("agentX")],
					query: "q",
					thread: makeThread(),
				}),
			);
			await flush();
			expect(started).toEqual(["first"]);
			gates[0].resolve();
			await flush();
			expect(started).toEqual(["first", "second"]);
			gates[1].resolve();
			await done;
		});

		it("the same agent can be called again in a later turn", async () => {
			const model = makeModel([
				streamOf([a2aCall(0, "id_1", "agentX", "first")]),
				streamOf([a2aCall(0, "id_2", "agentX", "second")]),
				streamOf([textChunk("done")]),
			]);
			const a2a = {
				useTool: jest.fn(async function* () {
					return "ok";
				}),
			} as unknown as A2AModule;
			const svc = new ToolCallingService(makeModelModule(model), a2a);

			const { result } = await drain(
				svc.run({
					messages: [],
					tools: [a2aTool("agentX")],
					query: "q",
					thread: makeThread(),
				}),
			);

			expect(a2a.useTool).toHaveBeenCalledTimes(2);
			expect(result.toolCallsExecuted).toBe(2);
		});

		it("an identical request to the same agent is not executed again", async () => {
			const model = makeModel([
				streamOf([a2aCall(0, "id_1", "agentX", "same request")]),
				streamOf([a2aCall(0, "id_2", "agentX", "  same request ")]),
				streamOf([textChunk("done")]),
			]);
			const a2a = {
				useTool: jest.fn(async function* () {
					return "ok";
				}),
			} as unknown as A2AModule;
			const svc = new ToolCallingService(makeModelModule(model), a2a);

			await drain(
				svc.run({
					messages: [],
					tools: [a2aTool("agentX")],
					query: "q",
					thread: makeThread(),
				}),
			);

			expect(a2a.useTool).toHaveBeenCalledTimes(1);
			expect(model.appendToolResult).toHaveBeenNthCalledWith(
				2,
				expect.anything(),
				{
					toolCallId: "id_2",
					toolName: "agentX",
					content:
						'A2A agent "agentX" was already asked this exact request. Use the earlier answer.',
					isError: true,
				},
			);
		});

		it("an identical request to the same agent in the same turn is not executed again", async () => {
			const model = makeModel([
				streamOf([
					a2aCall(0, "id_1", "agentX", "same request"),
					a2aCall(1, "id_2", "agentX", "same request"),
				]),
				streamOf([textChunk("done")]),
			]);
			const a2a = {
				useTool: jest.fn(async function* () {
					return "ok";
				}),
			} as unknown as A2AModule;
			const svc = new ToolCallingService(makeModelModule(model), a2a);

			await drain(
				svc.run({
					messages: [],
					tools: [a2aTool("agentX")],
					query: "q",
					thread: makeThread(),
				}),
			);

			expect(a2a.useTool).toHaveBeenCalledTimes(1);
			expect(model.appendToolResult).toHaveBeenNthCalledWith(
				2,
				expect.anything(),
				{
					toolCallId: "id_2",
					toolName: "agentX",
					content:
						'A2A agent "agentX" was already asked this exact request. Use the earlier answer.',
					isError: true,
				},
			);
		});

		it("a duplicate does not count toward the per-agent limit", async () => {
			const model = makeModel([
				streamOf([
					a2aCall(0, "id_1", "agentX", "r1"),
					a2aCall(1, "id_2", "agentX", "r2"),
					a2aCall(2, "id_3", "agentX", "r1"),
					a2aCall(3, "id_4", "agentX", "r3"),
				]),
				streamOf([textChunk("done")]),
			]);
			const a2a = {
				useTool: jest.fn(async function* () {
					return "ok";
				}),
			} as unknown as A2AModule;
			const svc = new ToolCallingService(makeModelModule(model), a2a);

			await drain(
				svc.run({
					messages: [],
					tools: [a2aTool("agentX")],
					query: "q",
					thread: makeThread(),
				}),
			);

			const requests = (a2a.useTool as jest.Mock).mock.calls.map((c) => c[1]);
			expect(requests).toEqual(["r1", "r2", "r3"]);
			const results = (model.appendToolResult as jest.Mock).mock.calls.map(
				(c) => c[1],
			);
			expect(results[2]).toEqual({
				toolCallId: "id_3",
				toolName: "agentX",
				content:
					'A2A agent "agentX" was already asked this exact request. Use the earlier answer.',
				isError: true,
			});
			expect(results[3]).toEqual({
				toolCallId: "id_4",
				toolName: "agentX",
				content: "ok",
			});
		});

		it("the 4th call to one agent in a run gets the call-limit error and is not executed", async () => {
			expect(MAX_A2A_CALLS_PER_AGENT).toBe(3);
			const model = makeModel([
				streamOf([
					a2aCall(0, "id_1", "agentX", "r1"),
					a2aCall(1, "id_2", "agentX", "r2"),
				]),
				streamOf([
					a2aCall(0, "id_3", "agentX", "r3"),
					a2aCall(1, "id_4", "agentX", "r4"),
				]),
				streamOf([textChunk("done")]),
			]);
			const a2a = {
				useTool: jest.fn(async function* () {
					return "ok";
				}),
			} as unknown as A2AModule;
			const svc = new ToolCallingService(makeModelModule(model), a2a);

			await drain(
				svc.run({
					messages: [],
					tools: [a2aTool("agentX")],
					query: "q",
					thread: makeThread(),
				}),
			);

			expect(a2a.useTool).toHaveBeenCalledTimes(3);
			expect(model.appendToolResult).toHaveBeenNthCalledWith(
				4,
				expect.anything(),
				{
					toolCallId: "id_4",
					toolName: "agentX",
					content: 'A2A agent "agentX" call limit (3) reached for this request.',
					isError: true,
				},
			);
		});

		it("a failed call is an error result and counts neither as asked nor toward the limit", async () => {
			const errorSpy = jest
				.spyOn(loggers.intent, "error")
				.mockReturnValue(loggers.intent);
			const model = makeModel([
				streamOf([a2aCall(0, "id_1", "agentX", "r1")]),
				streamOf([
					a2aCall(0, "id_2", "agentX", "r1"),
					a2aCall(1, "id_3", "agentX", "r2"),
					a2aCall(2, "id_4", "agentX", "r3"),
				]),
				streamOf([textChunk("done")]),
			]);
			let calls = 0;
			const a2a = {
				useTool: jest.fn(async function* () {
					calls += 1;
					if (calls === 1) throw new Error("agent unreachable");
					return "ok";
				}),
			} as unknown as A2AModule;
			const svc = new ToolCallingService(makeModelModule(model), a2a);

			await drain(
				svc.run({
					messages: [],
					tools: [a2aTool("agentX")],
					query: "q",
					thread: makeThread(),
				}),
			);
			errorSpy.mockRestore();

			const requests = (a2a.useTool as jest.Mock).mock.calls.map((c) => c[1]);
			expect(requests).toEqual(["r1", "r1", "r2", "r3"]);
			const results = (model.appendToolResult as jest.Mock).mock.calls.map(
				(c) => c[1],
			);
			expect(results[0]).toEqual({
				toolCallId: "id_1",
				toolName: "agentX",
				content: 'Tool "agentX" failed: agent unreachable',
				isError: true,
			});
			expect(results.slice(1).map((r) => r.content)).toEqual([
				"ok",
				"ok",
				"ok",
			]);
		});

		describe("failure cap", () => {
			let errorSpy: jest.SpyInstance;
			beforeEach(() => {
				errorSpy = jest
					.spyOn(loggers.intent, "error")
					.mockReturnValue(loggers.intent);
			});
			afterEach(() => errorSpy.mockRestore());

			const resultsOf = (model: jest.Mocked<AnyModel>) =>
				(model.appendToolResult as jest.Mock).mock.calls.map((c) => c[1]);

			it("rejects a call to an agent that already failed the max times, without executing it", async () => {
				expect(MAX_A2A_FAILURES_PER_AGENT).toBe(2);
				const model = makeModel([
					streamOf([a2aCall(0, "id_1", "agentX", "r1")]),
					streamOf([a2aCall(0, "id_2", "agentX", "r1")]),
					streamOf([a2aCall(0, "id_3", "agentX", "r1")]),
					streamOf([textChunk("done")]),
				]);
				const a2a = {
					useTool: jest.fn(async function* () {
						throw new Error("agent unreachable");
					}),
				} as unknown as A2AModule;
				const svc = new ToolCallingService(makeModelModule(model), a2a);

				await drain(
					svc.run({
						messages: [],
						tools: [a2aTool("agentX")],
						query: "q",
						thread: makeThread(),
					}),
				);

				expect(a2a.useTool).toHaveBeenCalledTimes(2);
				expect(resultsOf(model)[2]).toEqual({
					toolCallId: "id_3",
					toolName: "agentX",
					content:
						'A2A agent "agentX" failed 2 times for this request. Do not call it again.',
					isError: true,
				});
			});

			it("rejects a queued same-turn call once the agent reached the cap", async () => {
				const model = makeModel([
					streamOf([
						a2aCall(0, "id_1", "agentX", "r1"),
						a2aCall(1, "id_2", "agentX", "r2"),
						a2aCall(2, "id_3", "agentX", "r3"),
					]),
					streamOf([textChunk("done")]),
				]);
				const a2a = {
					useTool: jest.fn(async function* () {
						throw new Error("agent unreachable");
					}),
				} as unknown as A2AModule;
				const svc = new ToolCallingService(makeModelModule(model), a2a);

				await drain(
					svc.run({
						messages: [],
						tools: [a2aTool("agentX")],
						query: "q",
						thread: makeThread(),
					}),
				);

				expect(a2a.useTool).toHaveBeenCalledTimes(2);
				expect(resultsOf(model)[2].content).toBe(
					'A2A agent "agentX" failed 2 times for this request. Do not call it again.',
				);
			});

			it("announces and counts only the queued same-turn calls that run", async () => {
				const model = makeModel([
					streamOf([
						a2aCall(0, "id_1", "agentX", "r1"),
						a2aCall(1, "id_2", "agentX", "r2"),
						a2aCall(2, "id_3", "agentX", "r3"),
					]),
					streamOf([textChunk("done")]),
				]);
				const a2a = {
					useTool: jest.fn(async function* () {
						throw new Error("agent unreachable");
					}),
				} as unknown as A2AModule;
				const svc = new ToolCallingService(makeModelModule(model), a2a);

				const { events, result } = await drain(
					svc.run({
						messages: [],
						tools: [a2aTool("agentX")],
						query: "q",
						thread: makeThread(),
					}),
				);

				const thinking = events.filter((e) => e.event === "thinking_process");
				expect(thinking).toHaveLength(2);
				expect(result.toolCallsExecuted).toBe(2);
				expect(resultsOf(model)[2].content).toBe(
					'A2A agent "agentX" failed 2 times for this request. Do not call it again.',
				);
			});

			it("one failure then a success still works", async () => {
				const model = makeModel([
					streamOf([a2aCall(0, "id_1", "agentX", "r1")]),
					streamOf([a2aCall(0, "id_2", "agentX", "r1")]),
					streamOf([textChunk("done")]),
				]);
				let calls = 0;
				const a2a = {
					useTool: jest.fn(async function* () {
						calls += 1;
						if (calls === 1) throw new Error("agent unreachable");
						return "ok";
					}),
				} as unknown as A2AModule;
				const svc = new ToolCallingService(makeModelModule(model), a2a);

				await drain(
					svc.run({
						messages: [],
						tools: [a2aTool("agentX")],
						query: "q",
						thread: makeThread(),
					}),
				);

				expect(a2a.useTool).toHaveBeenCalledTimes(2);
				expect(resultsOf(model)[1]).toEqual({
					toolCallId: "id_2",
					toolName: "agentX",
					content: "ok",
				});
			});

			it("failures of one agent do not affect another", async () => {
				const model = makeModel([
					streamOf([a2aCall(0, "id_1", "agentA", "r1")]),
					streamOf([a2aCall(0, "id_2", "agentA", "r2")]),
					streamOf([a2aCall(0, "id_3", "agentB", "r1")]),
					streamOf([textChunk("done")]),
				]);
				const a2a = {
					useTool: jest.fn(async function* (tool: ConnectorTool) {
						if (tool.toolName === "agentA") throw new Error("down");
						return "ok";
					}),
				} as unknown as A2AModule;
				const svc = new ToolCallingService(makeModelModule(model), a2a);

				await drain(
					svc.run({
						messages: [],
						tools: [a2aTool("agentA"), a2aTool("agentB")],
						query: "q",
						thread: makeThread(),
					}),
				);

				expect(a2a.useTool).toHaveBeenCalledTimes(3);
				expect(resultsOf(model)[2]).toEqual({
					toolCallId: "id_3",
					toolName: "agentB",
					content: "ok",
				});
			});
		});

		it("closes the A2A stream when the consumer stops mid-call", async () => {
			let closed = false;
			const a2a = {
				useTool: jest.fn(async function* () {
					try {
						yield {
							event: "thinking_process",
							data: { title: "inner", description: "" },
						};
						yield {
							event: "thinking_process",
							data: { title: "never read", description: "" },
						};
						return "ok";
					} finally {
						closed = true;
					}
				}),
			} as unknown as A2AModule;
			const model = makeModel([
				streamOf([a2aCall(0, "id_1", "agentX", "r1")]),
			]);
			const svc = new ToolCallingService(makeModelModule(model), a2a);
			const gen = svc.run({
				messages: [],
				tools: [a2aTool("agentX")],
				query: "q",
				thread: makeThread(),
			});
			for await (const event of gen) {
				if (event.event === "thinking_process" && event.data.title === "inner") {
					break;
				}
			}
			await flush();
			expect(closed).toBe(true);
		});
	});
});

describe("ToolCallingService tool events and artifacts", () => {
	const renderTool = mcpTool("render");
	const artifact = {
		kind: "artifact" as const,
		artifactId: "art-1",
		name: "chart.png",
		mimeType: "image/png",
	};
	const model = () =>
		makeModel([
			streamOf([toolCallChunk(0, "call_1", "render", '{"q":"foo"}')]),
			streamOf([textChunk("done")]),
		]);

	it("wraps each tool call in tool_start / tool_output and forwards its artifacts", async () => {
		const mcp = {
			useTool: jest.fn(async function* () {
				yield { event: "artifact_ready", data: artifact } as StreamEvent;
				return "rendered";
			}),
		} as unknown as MCPModule;
		const svc = new ToolCallingService(makeModelModule(model()), undefined, mcp);

		const { events } = await drain(
			svc.run({
				messages: [],
				tools: [renderTool],
				query: "q",
				thread: makeThread(),
				storeArtifacts: false,
			}),
		);

		const tool = { toolCallId: "call_1", protocol: "MCP", toolName: "render" };
		expect(events.slice(1)).toEqual([
			{ event: "tool_start", data: { ...tool, toolArgs: { q: "foo" } } },
			{ event: "artifact_ready", data: artifact },
			{ event: "tool_output", data: { ...tool, result: "rendered" } },
			{ event: "text_chunk", data: { delta: "done" } },
		]);
		expect(mcp.useTool).toHaveBeenCalledWith(
			renderTool,
			{ q: "foo" },
			{ userId: "user-1", threadId: "thread-1", storeArtifacts: false },
		);
	});

	it("closes tool_start with a tool_output when the tool throws", async () => {
		const mcp = {
			useTool: jest.fn(async function* () {
				throw new Error("exploded");
			}),
		} as unknown as MCPModule;
		const svc = new ToolCallingService(makeModelModule(model()), undefined, mcp);

		const { events } = await drain(
			svc.run({ messages: [], tools: [renderTool], query: "q", thread: makeThread() }),
		);

		expect(events.filter((e) => e.event === "tool_output")).toEqual([
			expect.objectContaining({
				data: expect.objectContaining({
					toolCallId: "call_1",
					result: expect.stringContaining("exploded"),
				}),
			}),
		]);
	});
});

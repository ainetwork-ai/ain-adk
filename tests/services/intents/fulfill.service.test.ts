import { setManifest } from "@/config/manifest";
import { IntentFulfillService } from "@/services/intents/fulfill.service";
import { ToolCallingService } from "@/services/tool-calling.service";
import { CONNECTOR_PROTOCOL_TYPE } from "@/types/connector";
import { MessageRole, ThreadType } from "@/types/memory";
import { loggers } from "@/utils/logger";

describe("IntentFulfillService", () => {
	beforeEach(() => {
		setManifest({
			name: "Test Agent",
			description: "Test agent",
		});
	});

	it("emits canonical message stream events alongside compatibility text chunks", async () => {
		const addMessagesToThread = jest.fn(async () => {});
		const generateMessages = jest.fn(() => []);
		const modelModule = {
			getModel: () => ({
				generateMessages,
				convertToolsToFunctions: () => [],
				appendMessages: jest.fn(),
				fetchStreamWithContextMessage: async () => ({
					async *[Symbol.asyncIterator]() {
						yield {
							delta: {
								content: "streamed reply",
							},
						};
					},
				}),
			}),
			getModelOptions: () => undefined,
		};
		const service = new IntentFulfillService(
			modelModule as any,
			{
				getAgentMemory: () => ({
					getAgentPrompt: async () => "",
				}),
				getThreadMemory: () => ({
					addMessagesToThread,
				}),
			} as any,
			new ToolCallingService(modelModule as any),
		);

		const stream = service.intentFulfill(
			[{ subquery: "hello there" }],
			{
				userId: "user-1",
				threadId: "thread-1",
				type: ThreadType.CHAT,
				title: "Thread",
				messages: [],
			},
			"hello there",
			false,
		);

		const events: string[] = [];
		const completedMessages: unknown[] = [];
		let finalMessage;

		while (true) {
			const result = await stream.next();
			if (result.done) {
				finalMessage = result.value;
				break;
			}
			events.push(result.value.event);
			if (result.value.event === "message_complete") {
				completedMessages.push(result.value.data.message);
			}
		}

		expect(events).toEqual([
			"message_start",
			"part_delta",
			"text_chunk",
			"message_complete",
		]);
		expect(finalMessage).toMatchObject({
			role: MessageRole.MODEL,
			schemaVersion: 2,
			parts: [{ kind: "text", text: "streamed reply" }],
		});
		expect(completedMessages).toEqual([finalMessage]);
		expect(generateMessages).toHaveBeenCalledWith(
			expect.objectContaining({
				query: "hello there",
				input: expect.objectContaining({
					role: MessageRole.USER,
					schemaVersion: 2,
					parts: [{ kind: "text", text: "hello there" }],
				}),
			}),
		);
		expect(addMessagesToThread).toHaveBeenCalledWith(
			"user-1",
			"thread-1",
			[
				expect.objectContaining({
					messageId: finalMessage?.messageId,
					role: MessageRole.MODEL,
				}),
			],
		);
	});

	it("uses provided canonical model input for single-intent fulfillment", async () => {
		const generateMessages = jest.fn(() => []);
		const modelModule = {
			getModel: () => ({
				generateMessages,
				convertToolsToFunctions: () => [],
				appendMessages: jest.fn(),
				fetchStreamWithContextMessage: async () => ({
					async *[Symbol.asyncIterator]() {
						yield {
							delta: {
								content: "structured reply",
							},
						};
					},
				}),
			}),
			getModelOptions: () => undefined,
		};
		const service = new IntentFulfillService(
			modelModule as any,
			{
				getAgentMemory: () => ({
					getAgentPrompt: async () => "",
				}),
				getThreadMemory: () => ({
					addMessagesToThread: jest.fn(async () => {}),
				}),
			} as any,
			new ToolCallingService(modelModule as any),
		);

		const modelInput = {
			messageId: "input-1",
			role: MessageRole.USER,
			timestamp: 100,
			schemaVersion: 2 as const,
			parts: [
				{ kind: "text" as const, text: "Summarize this" },
				{
					kind: "artifact" as const,
					artifactId: "art-1",
					previewText: "file preview",
				},
			],
		};

		const stream = service.intentFulfill(
			[{ subquery: "Summarize this\nfile preview" }],
			{
				userId: "user-1",
				threadId: "thread-1",
				type: ThreadType.CHAT,
				title: "Thread",
				messages: [],
			},
			"Summarize this\nfile preview",
			false,
			modelInput,
		);

		while (true) {
			const result = await stream.next();
			if (result.done) {
				break;
			}
		}

		expect(generateMessages).toHaveBeenCalledWith(
			expect.objectContaining({
				query: "Summarize this\nfile preview",
				input: modelInput,
			}),
		);
	});

	it("adds multi-intent intermediate results to context as canonical messages", async () => {
		let streamCallCount = 0;
		const generatedMessageInputs: Array<unknown[]> = [];
		const addMessagesToThread = jest.fn(async () => {});
		const modelModule = {
			getModel: () => ({
				generateMessages: ({ thread }: any) => {
					generatedMessageInputs.push(
						thread.messages.map((message: any) => ({
							role: message.role,
							schemaVersion: message.schemaVersion,
							parts: message.parts,
							metadata: message.metadata,
						})),
					);
					return [];
				},
				convertToolsToFunctions: () => [],
				appendMessages: jest.fn(),
				fetchStreamWithContextMessage: async () => {
					const response =
						streamCallCount === 0 ? "first reply" : "second reply";
					streamCallCount += 1;

					return {
						async *[Symbol.asyncIterator]() {
							yield {
								delta: {
									content: response,
								},
							};
						},
					};
				},
			}),
			getModelOptions: () => undefined,
		};

		const service = new IntentFulfillService(
			modelModule as any,
			{
				getAgentMemory: () => ({
					getAgentPrompt: async () => "",
				}),
				getThreadMemory: () => ({
					addMessagesToThread,
				}),
			} as any,
			new ToolCallingService(modelModule as any),
		);

		const stream = service.intentFulfill(
			[{ subquery: "first" }, { subquery: "second" }],
			{
				userId: "user-1",
				threadId: "thread-1",
				type: ThreadType.CHAT,
				title: "Thread",
				messages: [],
			},
			"original query",
			false,
		);

		let finalMessage;
		while (true) {
			const result = await stream.next();
			if (result.done) {
				finalMessage = result.value;
				break;
			}
		}

		expect(generatedMessageInputs).toHaveLength(2);
		expect(generatedMessageInputs[1]).toEqual([
			expect.objectContaining({
				role: MessageRole.MODEL,
				schemaVersion: 2,
				parts: [{ kind: "text", text: "first reply" }],
				metadata: { isThinking: true },
			}),
		]);
		expect(finalMessage).toMatchObject({
			role: MessageRole.MODEL,
			schemaVersion: 2,
			parts: [{ kind: "text", text: "second reply" }],
		});
	});

	it("persists tool-generated artifact parts into the final response message", async () => {
		let streamCallCount = 0;
		const artifactPart = {
			kind: "artifact" as const,
			artifactId: "art-9",
			name: "chart.png",
			mimeType: "image/png",
			size: 2048,
			downloadUrl: "/api/artifacts/art-9/download",
		};
		const useTool = jest.fn(async function* () {
			yield { event: "artifact_ready" as const, data: artifactPart };
			return "generated chart, see artifact art-9";
		});
		const addMessagesToThread = jest.fn(async () => {});
		const modelModule = {
			getModel: () => ({
				generateMessages: () => [],
				convertToolsToFunctions: () => [],
				appendAssistantToolCallTurn: jest.fn(),
				appendToolResult: jest.fn(),
				fetchStreamWithContextMessage: async () => {
					const isToolRequest = streamCallCount === 0;
					streamCallCount += 1;

					return {
						async *[Symbol.asyncIterator]() {
							if (isToolRequest) {
								yield {
									delta: {
										tool_calls: [
											{
												index: 0,
												id: "tool-call-1",
												function: {
													name: "gen_chart",
													arguments: "{}",
												},
											},
										],
									},
								};
								return;
							}

							yield { delta: { content: "here is your chart" } };
						},
					};
				},
			}),
			getModelOptions: () => undefined,
		};
		const toolCallingService = new ToolCallingService(
			modelModule as any,
			undefined,
			{
				getTools: () => [
					{
						toolName: "gen_chart",
						connectorName: "test-mcp",
						protocol: CONNECTOR_PROTOCOL_TYPE.MCP,
					},
				],
				useTool,
			} as any,
		);

		const service = new IntentFulfillService(
			modelModule as any,
			{
				getAgentMemory: () => ({
					getAgentPrompt: async () => "",
				}),
				getThreadMemory: () => ({
					addMessagesToThread,
				}),
			} as any,
			toolCallingService,
		);

		const stream = service.intentFulfill(
			[{ subquery: "make a chart" }],
			{
				userId: "user-1",
				threadId: "thread-1",
				type: ThreadType.CHAT,
				title: "Thread",
				messages: [],
			},
			"make a chart",
			false,
		);

		const events = [];
		let finalMessage: any;
		while (true) {
			const result = await stream.next();
			if (result.done) {
				finalMessage = result.value;
				break;
			}
			events.push(result.value);
		}

		expect(events).toContainEqual({
			event: "artifact_ready",
			data: artifactPart,
		});
		expect(finalMessage.parts).toEqual([
			{ kind: "text", text: "here is your chart" },
			artifactPart,
		]);
		const completeEvent: any = events.find(
			(event) => event.event === "message_complete",
		);
		expect(completeEvent.data.message.parts).toContainEqual(artifactPart);
		expect(addMessagesToThread).toHaveBeenCalledWith("user-1", "thread-1", [
			expect.objectContaining({
				parts: expect.arrayContaining([artifactPart]),
			}),
		]);
	});

	it("emits canonical tool events for MCP tool execution while preserving provider append fallback", async () => {
		let streamCallCount = 0;
		const appendAssistantToolCallTurn = jest.fn();
		const appendToolResult = jest.fn();
		const useTool = jest.fn(async function* () {
			return "tool result text";
		});
		const modelModule = {
			getModel: () => ({
				generateMessages: () => [],
				convertToolsToFunctions: () => [],
				appendAssistantToolCallTurn,
				appendToolResult,
				fetchStreamWithContextMessage: async () => {
					const isToolRequest = streamCallCount === 0;
					streamCallCount += 1;

					return {
						async *[Symbol.asyncIterator]() {
							if (isToolRequest) {
								yield {
									delta: {
										tool_calls: [
											{
												index: 0,
												id: "tool-call-1",
												function: {
													name: "search",
													arguments:
														'{"query":"hello","__adk_thinking_text":"checking sources"}',
												},
											},
										],
									},
								};
								return;
							}

							yield {
								delta: {
									content: "final answer",
								},
							};
						},
					};
				},
			}),
			getModelOptions: () => undefined,
		};
		const toolCallingService = new ToolCallingService(
			modelModule as any,
			undefined,
			{
				getTools: () => [
					{
						toolName: "search",
						connectorName: "test-mcp",
						protocol: CONNECTOR_PROTOCOL_TYPE.MCP,
					},
				],
				useTool,
			} as any,
		);

		const service = new IntentFulfillService(
			modelModule as any,
			{
				getAgentMemory: () => ({
					getAgentPrompt: async () => "",
				}),
				getThreadMemory: () => ({
					addMessagesToThread: jest.fn(async () => {}),
				}),
			} as any,
			toolCallingService,
		);

		const stream = service.intentFulfill(
			[{ subquery: "find info" }],
			{
				userId: "user-1",
				threadId: "thread-1",
				type: ThreadType.CHAT,
				title: "Thread",
				messages: [],
			},
			"find info",
			false,
		);

		const events = [];
		let finalMessage;
		while (true) {
			const result = await stream.next();
			if (result.done) {
				finalMessage = result.value;
				break;
			}
			events.push(result.value);
		}

		expect(events.map((event) => event.event)).toEqual([
			"thinking_process",
			"tool_start",
			"tool_output",
			"message_start",
			"part_delta",
			"text_chunk",
			"message_complete",
		]);
		expect(events[0]).toMatchObject({
			event: "thinking_process",
			data: {
				title: "[Test Agent] MCP 실행: search",
				description: "checking sources",
			},
		});
		expect(events[1]).toEqual({
			event: "tool_start",
			data: {
				toolCallId: "tool-call-1",
				protocol: CONNECTOR_PROTOCOL_TYPE.MCP,
				toolName: "search",
				toolArgs: {
					query: "hello",
				},
			},
		});
		expect(events[2]).toEqual({
			event: "tool_output",
			data: {
				toolCallId: "tool-call-1",
				protocol: CONNECTOR_PROTOCOL_TYPE.MCP,
				toolName: "search",
				result: "tool result text",
			},
		});
		expect(useTool).toHaveBeenCalledWith(
			expect.objectContaining({ toolName: "search" }),
			{ query: "hello" },
			expect.objectContaining({ threadId: expect.any(String) }),
		);
		expect(appendAssistantToolCallTurn).toHaveBeenCalledWith(
			[],
			expect.objectContaining({ content: null }),
		);
		expect(appendToolResult).toHaveBeenCalledWith([], {
			toolCallId: "tool-call-1",
			toolName: "search",
			content: "tool result text",
		});
		expect(finalMessage).toMatchObject({
			role: MessageRole.MODEL,
			schemaVersion: 2,
			parts: [{ kind: "text", text: "final answer" }],
		});
	});

	it("emits canonical tool events for A2A tool execution", async () => {
		let streamCallCount = 0;
		const appendAssistantToolCallTurn = jest.fn();
		const appendToolResult = jest.fn();
		const modelModule = {
			getModel: () => ({
				generateMessages: () => [],
				convertToolsToFunctions: () => [],
				appendAssistantToolCallTurn,
				appendToolResult,
				fetchStreamWithContextMessage: async () => {
					const isToolRequest = streamCallCount === 0;
					streamCallCount += 1;

					return {
						async *[Symbol.asyncIterator]() {
							if (isToolRequest) {
								yield {
									delta: {
										tool_calls: [
											{
												index: 0,
												id: "a2a-call-1",
												function: {
													name: "remote_agent",
													arguments:
														'{"__adk_thinking_text":"asking remote agent"}',
												},
											},
										],
									},
								};
								return;
							}

							yield {
								delta: {
									content: "answer after remote result",
								},
							};
						},
					};
				},
			}),
			getModelOptions: () => undefined,
		};
		const toolCallingService = new ToolCallingService(modelModule as any, {
			getTools: async () => [
				{
					toolName: "remote_agent",
					connectorName: "remote",
					protocol: CONNECTOR_PROTOCOL_TYPE.A2A,
				},
			],
			useTool: () =>
				(async function* () {
					yield {
						event: "thinking_process" as const,
						data: {
							title: "Remote agent",
							description: "working",
						},
					};
					return "remote result text";
				})(),
		} as any);

		const service = new IntentFulfillService(
			modelModule as any,
			{
				getAgentMemory: () => ({
					getAgentPrompt: async () => "",
				}),
				getThreadMemory: () => ({
					addMessagesToThread: jest.fn(async () => {}),
				}),
			} as any,
			toolCallingService,
		);

		const stream = service.intentFulfill(
			[{ subquery: "ask remote" }],
			{
				userId: "user-1",
				threadId: "thread-1",
				type: ThreadType.CHAT,
				title: "Thread",
				messages: [],
			},
			"ask remote",
			false,
		);

		const events = [];
		for await (const event of stream) {
			events.push(event);
		}

		expect(events).toEqual(
			expect.arrayContaining([
				{
					event: "tool_start",
				data: {
					toolCallId: "a2a-call-1",
					protocol: CONNECTOR_PROTOCOL_TYPE.A2A,
					toolName: "remote_agent",
					toolArgs: {},
				},
			},
				{
					event: "tool_output",
					data: {
						toolCallId: "a2a-call-1",
						protocol: CONNECTOR_PROTOCOL_TYPE.A2A,
						toolName: "remote_agent",
						result: "remote result text",
					},
				},
				{
					event: "thinking_process",
					data: {
						title: "Remote agent",
						description: "working",
					},
				},
			]),
		);
		expect(events.at(-1)).toMatchObject({
			event: "message_complete",
			data: {
				message: {
					role: MessageRole.MODEL,
					schemaVersion: 2,
					parts: [{ kind: "text", text: "answer after remote result" }],
				},
			},
		});
		expect(appendToolResult).toHaveBeenCalledWith([], {
			toolCallId: "a2a-call-1",
			toolName: "remote_agent",
			content: "remote result text",
		});
	});

	describe("native artifact input", () => {
		const artifactPart = {
			kind: "artifact" as const,
			artifactId: "art-1",
			mimeType: "image/png",
			size: 3,
		};
		const modelInput = {
			messageId: "input-1",
			role: MessageRole.USER,
			timestamp: 100,
			schemaVersion: 2 as const,
			parts: [{ kind: "text" as const, text: "original" }, artifactPart],
		};
		const thread = () => ({
			userId: "user-1",
			threadId: "thread-1",
			type: ThreadType.CHAT,
			title: "Thread",
			messages: [],
		});

		function setup() {
			// Async on purpose: providers that load bytes return a Promise.
			const generateMessages = jest.fn(async (_params: any) => []);
			const modelModule = {
				getModel: () => ({
					generateMessages,
					convertToolsToFunctions: () => [],
					fetchStreamWithContextMessage: async () => ({
						async *[Symbol.asyncIterator]() {
							yield { delta: { content: "reply" } };
						},
					}),
				}),
				getModelOptions: () => undefined,
			};
			const service = new IntentFulfillService(
				modelModule as any,
				{
					getAgentMemory: () => ({ getAgentPrompt: async () => "" }),
					getThreadMemory: () => ({
						addMessagesToThread: jest.fn(async () => {}),
					}),
				} as any,
				new ToolCallingService(modelModule as any),
			);
			return { service, generateMessages };
		}

		async function drainResult(stream: AsyncGenerator<any, any>) {
			while (true) {
				const result = await stream.next();
				if (result.done) {
					return result.value;
				}
			}
		}

		it("passes the loader and input to an async generateMessages (single intent)", async () => {
			const { service, generateMessages } = setup();
			const loader = jest.fn();
			const finalMessage = await drainResult(
				service.intentFulfill(
					[{ subquery: "original" }],
					thread(),
					"original",
					false,
					modelInput,
					loader,
				),
			);

			expect(generateMessages).toHaveBeenCalledWith(
				expect.objectContaining({
					input: modelInput,
					resolveArtifactContent: loader,
				}),
			);
			expect(finalMessage.parts[0]).toEqual({ kind: "text", text: "reply" });
		});

		it("never logs the provider messages, which may carry artifact bytes", async () => {
			const { service, generateMessages } = setup();
			generateMessages.mockResolvedValue([
				{ content: "data:image/png;base64,SECRETBYTES" },
			] as any);
			const debug = jest.spyOn(loggers.intent, "debug");
			await drainResult(
				service.intentFulfill(
					[{ subquery: "original" }],
					thread(),
					"original",
					false,
					modelInput,
					jest.fn(),
				),
			);

			expect(JSON.stringify(debug.mock.calls)).not.toContain("SECRETBYTES");
			debug.mockRestore();
		});

		it("never logs a full long subquery at info level", async () => {
			const { service } = setup();
			const marker = "M".repeat(1000);
			const info = jest.spyOn(loggers.intent, "info");
			await drainResult(
				service.intentFulfill(
					[{ subquery: marker }],
					thread(),
					marker,
					false,
					modelInput,
					jest.fn(),
				),
			);

			expect(info).toHaveBeenCalled();
			for (const call of info.mock.calls) {
				expect(JSON.stringify(call)).not.toContain("M".repeat(300));
			}
			info.mockRestore();
		});

		it("gives every subquery the attached artifacts and the loader (multi intent)", async () => {
			const { service, generateMessages } = setup();
			const loader = jest.fn();
			await drainResult(
				service.intentFulfill(
					[{ subquery: "first" }, { subquery: "second" }],
					thread(),
					"original",
					false,
					modelInput,
					loader,
				),
			);

			expect(generateMessages).toHaveBeenCalledTimes(2);
			for (const [i, subquery] of ["first", "second"].entries()) {
				const params = generateMessages.mock.calls[i][0];
				expect(params.resolveArtifactContent).toBe(loader);
				expect(params.input.parts).toEqual([
					{ kind: "text", text: subquery },
					artifactPart,
				]);
			}
		});
	});
});

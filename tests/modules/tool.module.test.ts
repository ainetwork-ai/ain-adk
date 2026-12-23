import { getArtifactModule } from "@/config/modules";
import { setManifest } from "@/config/manifest";
import { ArtifactModule, ToolModule } from "@/modules";
import { ArtifactService } from "@/services/artifact.service";
import { ToolCallingService } from "@/services/tool-calling.service";
import { CONNECTOR_PROTOCOL_TYPE } from "@/types/connector";
import { ThreadType } from "@/types/memory";
import { ADK_THINKING_ARG } from "@/utils/tool-args";
import { TestArtifactStore } from "../helpers/test-artifact-store";

jest.mock("@/config/modules", () => ({
	getArtifactModule: jest.fn(),
}));

/** A model that calls `name` once with `args`, then answers "ok". */
function modelCalling(name: string, args: Record<string, unknown>) {
	const turns = [
		[
			{
				delta: {
					tool_calls: [
						{
							index: 0,
							id: "c1",
							type: "function",
							function: { name, arguments: JSON.stringify(args) },
						},
					],
				},
			},
		],
		[{ delta: { content: "ok" } }],
	];
	return {
		convertToolsToFunctions: jest.fn(() => []),
		fetchStreamWithContextMessage: async () =>
			(async function* () {
				yield* turns.shift() ?? [];
			})(),
		appendAssistantToolCallTurn: jest.fn(),
		appendToolResult: jest.fn(),
	};
}

async function run(
	toolModule: ToolModule,
	model: ReturnType<typeof modelCalling>,
	artifactService?: ArtifactService,
) {
	setManifest({ name: "test", description: "test" } as any);
	const service = new ToolCallingService(
		{ getModel: () => model, getModelOptions: () => ({}) } as any,
		undefined,
		undefined,
		artifactService,
		toolModule,
	);
	const events = [];
	for await (const event of service.run({
		messages: [],
		tools: await service.getTools({ toolPrompt: "why" }),
		query: "q",
		thread: {
			type: ThreadType.CHAT,
			userId: "user-1",
			threadId: "thread-1",
			title: "t",
			messages: [],
		},
	})) {
		events.push(event);
	}
	return {
		events,
		toolResult: model.appendToolResult.mock.calls[0][1].content as string,
	};
}

describe("ToolModule", () => {
	beforeEach(() => jest.mocked(getArtifactModule).mockReturnValue(undefined));

	it("offers registered functions to the model and runs them as the caller", async () => {
		// A retriever (RAG) is just a function scoped to the calling user.
		const search = jest.fn(async (args, context) => [
			{ source: "handbook.pdf", text: `${context.userId}: ${args.query}` },
		]);
		const tools = new ToolModule();
		tools.addTool({
			name: "search_knowledge",
			description: "Searches the user's documents",
			inputSchema: {
				type: "object",
				properties: { query: { type: "string" } },
				required: ["query"],
			},
			handler: search,
		});

		expect(tools.getTools("why")).toEqual([
			{
				toolName: "search_knowledge",
				connectorName: "function",
				protocol: CONNECTOR_PROTOCOL_TYPE.FUNCTION,
				description: "Searches the user's documents",
				inputSchema: expect.objectContaining({
					required: ["query", ADK_THINKING_ARG],
				}),
			},
		]);

		const { toolResult, events } = await run(
			tools,
			modelCalling("search_knowledge", {
				query: "leave policy",
				[ADK_THINKING_ARG]: "looking it up",
			}),
		);
		expect(search).toHaveBeenCalledWith(
			{ query: "leave policy" },
			{ userId: "user-1", threadId: "thread-1", openArtifact: undefined },
		);
		expect(toolResult).toContain("user-1: leave policy");
		expect(events.map((event) => event.event)).toEqual(
			expect.arrayContaining(["tool_start", "tool_output"]),
		);
	});

	it("lets a tool read only files the caller may read, and files large results", async () => {
		const artifactModule = new ArtifactModule(new TestArtifactStore());
		jest.mocked(getArtifactModule).mockReturnValue(artifactModule);
		const artifactService = new ArtifactService(artifactModule);
		const mine = await artifactService.uploadArtifact("user-1", {
			name: "rows.csv",
			mimeType: "text/csv",
			data: new TextEncoder().encode("id\n1\n2"),
		});
		const theirs = await artifactService.uploadArtifact("user-2", {
			name: "secret.csv",
			mimeType: "text/csv",
			data: new TextEncoder().encode("id\n9"),
		});

		const tools = new ToolModule();
		tools.addTool({
			name: "count_rows",
			description: "Counts rows of a file",
			handler: async (args, context) => {
				const file = await context.openArtifact?.(args.file as string);
				const lines = new TextDecoder().decode(file?.body).split("\n");
				return { rows: lines.length - 1 };
			},
		});
		tools.addTool({
			name: "export_all",
			description: "Returns every row",
			handler: () =>
				Array.from({ length: 5_000 }, (_, id) => ({ id, amount: id * 10 })),
		});

		const own = await run(
			tools,
			modelCalling("count_rows", { file: mine.artifactId }),
			artifactService,
		);
		expect(own.toolResult).toContain('{\\"rows\\":2}');

		// Someone else's file: the error reaches the model, not the content.
		const other = await run(
			tools,
			modelCalling("count_rows", { file: theirs.artifactId }),
			artifactService,
		);
		expect(other.toolResult).toContain("Artifact access denied");

		// Same path as MCP results: saved as a CSV and attached to the answer.
		const large = await run(tools, modelCalling("export_all", {}), artifactService);
		expect(large.toolResult).toContain("export_all-result-0.csv");
		expect(large.events).toContainEqual({
			event: "artifact_ready",
			data: expect.objectContaining({ mimeType: "text/csv" }),
		});
	});

	it("rejects bad or duplicate names and reports handler errors to the model", async () => {
		const tools = new ToolModule();
		const tool = {
			name: "boom",
			description: "fails",
			handler: () => {
				throw new Error("index offline");
			},
		};
		tools.addTool(tool);
		expect(() => tools.addTool(tool)).toThrow("already registered");
		expect(() => tools.addTool({ ...tool, name: "no spaces" })).toThrow(
			"Invalid tool name",
		);

		const { toolResult } = await run(tools, modelCalling("boom", {}));
		expect(toolResult).toContain("index offline");
	});
});

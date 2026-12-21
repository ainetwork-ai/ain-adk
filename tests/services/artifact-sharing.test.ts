import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import ExcelJS from "exceljs";
import { setManifest } from "@/config/manifest";
import { XLSX_MIME_TYPE } from "@/modules/artifacts/extract-text";
import {
	serializeMessageForModelFallback,
	serializePartForModelFallback,
} from "@/utils/message";
import { ArtifactModule, LocalArtifactStore } from "@/modules";
import { A2AModule } from "@/modules/a2a/a2a.module";
import { A2AService } from "@/services/a2a.service";
import { ArtifactService } from "@/services/artifact.service";
import { ToolCallingService } from "@/services/tool-calling.service";
import { CONNECTOR_PROTOCOL_TYPE } from "@/types/connector";
import {
	type ArtifactContentPart,
	MessageRole,
	ThreadType,
} from "@/types/memory";

const SHARE_URL = "https://drive.example.com/art-1?sig=abc";

const artifactPart: ArtifactContentPart = {
	kind: "artifact",
	artifactId: "art-1",
	name: "chart.png",
	mimeType: "image/png",
	size: 3,
	downloadUrl: "/api/artifacts/art-1/download",
};

function makeService(
	store: Record<string, unknown>,
	options: Record<string, unknown> = {},
) {
	return new ArtifactService({
		getStore: () => ({
			get: jest.fn(async () => ({
				artifactId: "art-1",
				userId: "user-1",
				status: "ready",
			})),
			...store,
		}),
		getOptions: () => options,
	} as any);
}

describe("artifact sharing between agents", () => {
	afterEach(() => jest.restoreAllMocks());

	it("swaps in a store-issued share URL only for artifacts the user may read", async () => {
		const createShareUrl = jest.fn(async () => SHARE_URL);
		const service = makeService({ createShareUrl });
		const text = { kind: "text" as const, text: "hi" };

		await expect(
			service.shareArtifactParts("user-1", [text, artifactPart]),
		).resolves.toEqual([text, { ...artifactPart, downloadUrl: SHARE_URL }]);
		await expect(
			service.shareArtifactParts("someone-else", [artifactPart]),
		).resolves.toEqual([artifactPart]);
		expect(createShareUrl).toHaveBeenCalledTimes(1);

		// Stores without share links leave parts untouched.
		await expect(
			makeService({}).shareArtifactParts("user-1", [artifactPart]),
		).resolves.toEqual([artifactPart]);
	});

	it("loads peer-shared links from trusted origins only", async () => {
		const fetchMock = jest
			.spyOn(globalThis, "fetch")
			.mockResolvedValue(
				new Response(new Uint8Array([1, 2, 3]), {
					headers: { "content-type": "image/png" },
				}),
			);
		const parts = [
			{ ...artifactPart, downloadUrl: SHARE_URL },
			{
				...artifactPart,
				artifactId: "evil",
				downloadUrl: "http://169.254.169.254/latest/meta-data",
			},
		];

		expect(makeService({}).createRemoteArtifactResolver(parts)).toBeUndefined();

		const resolve = makeService(
			{},
			{ trustedShareOrigins: ["https://drive.example.com"] },
		).createRemoteArtifactResolver(parts);
		await expect(resolve?.("evil")).rejects.toMatchObject({ status: 403 });
		await expect(resolve?.("unknown")).rejects.toMatchObject({ status: 403 });
		expect(fetchMock).not.toHaveBeenCalled();

		await expect(resolve?.("art-1")).resolves.toMatchObject({
			body: new Uint8Array([1, 2, 3]),
			mimeType: "image/png",
		});
		expect(fetchMock.mock.calls[0][1]).toMatchObject({ redirect: "error" });
	});

	it("rejects peer-shared files over the size limit", async () => {
		jest
			.spyOn(globalThis, "fetch")
			.mockResolvedValue(new Response(new Uint8Array(10)));
		const resolve = makeService(
			{},
			{ trustedShareOrigins: ["https://drive.example.com"], maxSizeBytes: 5 },
		).createRemoteArtifactResolver([
			{ ...artifactPart, downloadUrl: SHARE_URL },
		]);
		await expect(resolve?.("art-1")).rejects.toMatchObject({ status: 413 });
	});

	it("sends attachments to a peer as A2A file parts", () => {
		const a2aModule = new A2AModule();
		const message = a2aModule.getMessagePayload("hello", "thread-1", undefined, [
			{ ...artifactPart, downloadUrl: SHARE_URL },
		]);
		expect(message.parts).toMatchObject([
			{ kind: "text", text: "hello" },
			{
				kind: "file",
				file: { uri: SHARE_URL, name: "chart.png", mimeType: "image/png" },
				metadata: { artifactId: "art-1", size: 3 },
			},
		]);
	});

	it("forwards only peer-reachable links on A2A tool calls", async () => {
		setManifest({ name: "test", description: "test" } as any);
		const tool = {
			toolName: "peer",
			connectorName: "peer",
			protocol: CONNECTOR_PROTOCOL_TYPE.A2A,
		};
		const returned = { ...artifactPart, artifactId: "peer-file" };
		const useTool = jest.fn(async function* () {
			yield { event: "artifact_ready" as const, data: returned };
			return `done\n${serializePartForModelFallback(returned)}`;
		});
		const calls = [
			[
				{
					delta: {
						tool_calls: [
							{
								index: 0,
								id: "c1",
								type: "function",
								function: { name: "peer", arguments: "{}" },
							},
						],
					},
				},
			],
			[{ delta: { content: "ok" } }],
		];
		const model = {
			convertToolsToFunctions: () => [],
			fetchStreamWithContextMessage: async () =>
				(async function* () {
					yield* calls.shift() ?? [];
				})(),
			appendAssistantToolCallTurn: jest.fn(),
			appendToolResult: jest.fn(),
		};
		const service = new ToolCallingService(
			{ getModel: () => model, getModelOptions: () => ({}) } as any,
			{ useTool } as any,
			undefined,
			Object.assign(makeService({ createShareUrl: async () => SHARE_URL }), {
				importSharedArtifact: async (
					_userId: string,
					_threadId: string,
					part: ArtifactContentPart,
				) => ({ ...part, artifactId: "local-copy", previewText: "ROW-30000" }),
			}),
		);

		const stream = service.run({
			messages: [],
			tools: [tool as any],
			query: "q",
			thread: {
				type: ThreadType.CHAT,
				userId: "user-1",
				threadId: "thread-1",
				title: "t",
				messages: [],
			},
			attachments: [artifactPart],
		});
		for await (const _ of stream) {
			// drain
		}
		expect((useTool.mock.calls[0] as unknown[])[3]).toEqual([
			{ ...artifactPart, downloadUrl: SHARE_URL },
		]);
		// The peer answered with a link: the model reads our imported copy.
		expect(JSON.stringify(model.appendToolResult.mock.calls[0])).toContain(
			"ROW-30000",
		);

		// Without a share-capable store, relative URLs are dropped entirely.
		calls.push(
			[
				{
					delta: {
						tool_calls: [
							{
								index: 0,
								id: "c2",
								type: "function",
								function: { name: "peer", arguments: "{}" },
							},
						],
					},
				},
			],
			[{ delta: { content: "ok" } }],
		);
		const plain = new ToolCallingService(
			{ getModel: () => model, getModelOptions: () => ({}) } as any,
			{ useTool } as any,
		);
		for await (const _ of plain.run({
			messages: [],
			tools: [tool as any],
			query: "q",
			thread: {
				type: ThreadType.CHAT,
				userId: "user-1",
				threadId: "thread-1",
				title: "t",
				messages: [],
			},
			attachments: [artifactPart],
		})) {
			// drain
		}
		expect((useTool.mock.calls[1] as unknown[])[3]).toEqual([]);
	});

	it("wires share links through the A2A server in both directions", async () => {
		const handleQuery = jest.fn(async function* () {
			yield {
				event: "message_complete" as const,
				data: {
					message: {
						schemaVersion: 2 as const,
						messageId: "msg-1",
						role: MessageRole.MODEL,
						timestamp: 1,
						parts: [{ ...artifactPart, previewText: "FULL-FILE-TEXT" }],
					},
				},
			};
			return undefined;
		});
		const resolver = jest.fn();
		const publish = jest.fn();
		const service = new A2AService(
			{ handleQuery } as any,
			{
				createRemoteArtifactResolver: () => resolver,
				extractRemoteArtifactText: async (input: unknown) => input,
				shareArtifactParts: async (_userId: string, parts: unknown[]) =>
					parts.map((part) => ({ ...(part as object), downloadUrl: SHARE_URL })),
			} as any,
		);

		await service.execute(
			{
				userMessage: {
					contextId: "thread-1",
					metadata: { agentId: "agent-1", type: ThreadType.CHAT },
					parts: [{ kind: "text", text: "hello" }],
				},
			} as any,
			{ publish } as any,
		);

		expect((handleQuery.mock.calls[0] as unknown[])[1]).toMatchObject({
			resolveArtifactContent: resolver,
		});
		const artifactUpdate = publish.mock.calls
			.map(([event]) => event)
			.find((event) => event.kind === "artifact-update");
		expect(artifactUpdate.artifact.parts).toContainEqual(
			expect.objectContaining({
				kind: "file",
				file: expect.objectContaining({ uri: SHARE_URL }),
			}),
		);
		// A linked file travels as the link alone, never with its text.
		expect(JSON.stringify(publish.mock.calls)).not.toContain("FULL-FILE-TEXT");
	});

	it("exchanges files between two agents over a shared local directory", async () => {
		const baseDir = mkdtempSync(path.join(tmpdir(), "ain-adk-shared-"));
		try {
			const agent = () =>
				new ArtifactService(
					new ArtifactModule(new LocalArtifactStore({ baseDir, shared: true })),
				);
			const sender = agent();
			const receiver = agent();

			const stored = await sender.uploadArtifact("user-1", {
				name: "chart.png",
				mimeType: "image/png",
				data: new Uint8Array([1, 2, 3]),
			});
			const [shared] = await sender.shareArtifactParts("user-1", [
				{ ...artifactPart, artifactId: stored.artifactId },
			]);
			expect(shared.downloadUrl).toMatch(/^file:\/\//);

			// The receiving agent only ever sees the link, as on the A2A wire.
			writeFileSync(path.join(baseDir, "secret.txt"), "nope");
			const resolve = receiver.createRemoteArtifactResolver([
				shared,
				{
					...artifactPart,
					artifactId: "outside",
					downloadUrl: pathToFileURL("/etc/hosts").href,
				},
				{
					...artifactPart,
					artifactId: "not-an-artifact",
					downloadUrl: pathToFileURL(path.join(baseDir, "secret.txt")).href,
				},
			]);
			await expect(resolve?.(stored.artifactId)).resolves.toMatchObject({
				body: new Uint8Array([1, 2, 3]),
				mimeType: "image/png",
			});
			await expect(resolve?.("outside")).rejects.toMatchObject({ status: 403 });
			await expect(resolve?.("not-an-artifact")).rejects.toMatchObject({
				status: 403,
			});

			// Sharing is opt-in: a plain local store issues no links.
			const plain = new ArtifactService(
				new ArtifactModule(new LocalArtifactStore({ baseDir })),
			);
			await expect(
				plain.shareArtifactParts("user-1", [
					{ ...artifactPart, artifactId: stored.artifactId },
				]),
			).resolves.toMatchObject([{ downloadUrl: artifactPart.downloadUrl }]);
			expect(plain.createRemoteArtifactResolver([shared])).toBeUndefined();
		} finally {
			rmSync(baseDir, { recursive: true, force: true });
		}
	});

	it("leaves text extraction of a linked file to the receiving agent", async () => {
		const baseDir = mkdtempSync(path.join(tmpdir(), "ain-adk-shared-"));
		try {
			const agent = () =>
				new ArtifactService(
					new ArtifactModule(new LocalArtifactStore({ baseDir, shared: true })),
				);
			const workbook = new ExcelJS.Workbook();
			workbook.addWorksheet("Licenses").addRows([
				["package", "license"],
				["left-pad", "MIT"],
			]);
			const sender = agent();
			const stored = await sender.uploadArtifact("user-1", {
				name: "licenses.xlsx",
				mimeType: XLSX_MIME_TYPE,
				data: new Uint8Array(await workbook.xlsx.writeBuffer()),
			});
			const part: ArtifactContentPart = {
				kind: "artifact",
				artifactId: stored.artifactId,
				name: stored.name,
				mimeType: stored.mimeType,
				size: stored.size,
				previewText: stored.previewText,
			};
			expect(part.previewText).toContain("left-pad | MIT");

			// Sender: the tool call carries the link, not the extracted text.
			setManifest({ name: "test", description: "test" } as any);
			const useTool = jest.fn(async function* () {
				return "done";
			});
			const calls = [
				[
					{
						delta: {
							tool_calls: [
								{
									index: 0,
									id: "c1",
									type: "function",
									function: { name: "peer", arguments: "{}" },
								},
							],
						},
					},
				],
				[{ delta: { content: "ok" } }],
			];
			const model = {
				convertToolsToFunctions: () => [],
				fetchStreamWithContextMessage: async () =>
					(async function* () {
						yield* calls.shift() ?? [];
					})(),
				appendAssistantToolCallTurn: jest.fn(),
				appendToolResult: jest.fn(),
			};
			const query = serializeMessageForModelFallback({
				schemaVersion: 2,
				messageId: "m1",
				role: MessageRole.USER,
				timestamp: 1,
				parts: [{ kind: "text", text: "Which licenses are used?" }, part],
			});
			expect(query).toContain("left-pad | MIT");
			for await (const _ of new ToolCallingService(
				{ getModel: () => model, getModelOptions: () => ({}) } as any,
				{ useTool } as any,
				undefined,
				sender,
			).run({
				messages: [],
				tools: [
					{
						toolName: "peer",
						connectorName: "peer",
						protocol: CONNECTOR_PROTOCOL_TYPE.A2A,
					} as any,
				],
				query,
				thread: {
					type: ThreadType.CHAT,
					userId: "user-1",
					threadId: "thread-1",
					title: "t",
					messages: [],
				},
				attachments: [part],
			})) {
				// drain
			}
			const [, sentQuery, , sentParts] = useTool.mock.calls[0] as unknown as [
				unknown,
				string,
				unknown,
				ArtifactContentPart[],
			];
			expect(sentQuery).toContain("Which licenses are used?");
			expect(sentQuery).toContain("[Artifact: licenses.xlsx");
			expect(sentQuery).not.toContain("left-pad");
			expect(sentParts).toMatchObject([
				{ artifactId: stored.artifactId, previewText: undefined },
			]);
			expect(sentParts[0].downloadUrl).toMatch(/^file:\/\//);

			// Receiver: reads the original through the link and extracts it.
			const received = await agent().extractRemoteArtifactText({
				parts: [
					{ kind: "text", text: sentQuery },
					{ ...sentParts[0], previewText: undefined },
				],
			});
			expect(received.parts[1]).toMatchObject({
				previewText: expect.stringContaining("left-pad | MIT"),
			});
		} finally {
			rmSync(baseDir, { recursive: true, force: true });
		}
	});
});

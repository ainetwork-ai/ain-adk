import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { getArtifactModule } from "@/config/modules";
import { ArtifactModule, LocalArtifactStore } from "@/modules";
import { MCPModule } from "@/modules/mcp/mcp.module";
import { ArtifactService } from "@/services/artifact.service";
import { CONNECTOR_PROTOCOL_TYPE } from "@/types/connector";
import type { ArtifactContentPart } from "@/types/memory";
import { toResultFile } from "@/utils/result-file";

jest.mock("@/config/modules", () => ({ getArtifactModule: jest.fn() }));

const decode = (data: Uint8Array) => new TextDecoder().decode(data);

describe("toResultFile", () => {
	it("writes every row and column of tabular JSON to CSV", () => {
		const rows = Array.from({ length: 30_000 }, (_, i) => ({
			id: i,
			name: `고객 "${i}"`,
			note: i === 7 ? "a,b\nc" : null,
			...(i === 29_999 ? { late: { nested: true } } : {}),
		}));
		const file = toResultFile(JSON.stringify(rows));
		const lines = decode(file.data).replace(/^\uFEFF/, "").trimEnd().split("\r\n");

		expect(file).toMatchObject({
			extension: "csv",
			mimeType: "text/csv",
			rows: 30_000,
			columns: ["id", "name", "note", "late"],
		});
		expect(lines).toHaveLength(30_001);
		expect(lines[0]).toBe("id,name,note,late");
		expect(lines[1]).toBe('0,"고객 ""0""",,');
		expect(lines[8]).toBe('7,"고객 ""7""","a,b\nc",');
		expect(lines[30_000]).toBe('29999,"고객 ""29999""",,"{""nested"":true}"');
		expect(file.preview).toContain("전체 30000행 × 4열");
		expect(file.preview.split("\n").length).toBeLessThan(30);
	});

	it("keeps other JSON and plain text byte-for-byte", () => {
		const json = JSON.stringify({ total: 2, items: [1, 2] });
		expect(toResultFile(json)).toMatchObject({ extension: "json" });
		expect(decode(toResultFile(json).data)).toBe(json);

		const text = "x".repeat(5_000);
		const file = toResultFile(text);
		expect(file.extension).toBe("txt");
		expect(decode(file.data)).toBe(text);
		expect(file.preview).toContain("전체 5000자");
	});
});

describe("large results travel as files", () => {
	let baseDir: string;
	beforeEach(() => {
		baseDir = mkdtempSync(path.join(tmpdir(), "ain-adk-results-"));
	});
	afterEach(() => rmSync(baseDir, { recursive: true, force: true }));

	const agent = () =>
		new ArtifactModule(new LocalArtifactStore({ baseDir, shared: true }));

	it("saves an oversized tool result as a file and hands it to the calling agent's user", async () => {
		// Peer agent: a query tool returns 5,000 rows.
		const peer = agent();
		jest.mocked(getArtifactModule).mockReturnValue(peer);
		const rows = Array.from({ length: 5_000 }, (_, i) => ({
			id: i,
			amount: i * 10,
		}));
		const module = new MCPModule();
		module.addMCPConnector({ srv: {} as any });
		(module as any).mcpConnectors.get("srv").client = {
			callTool: async () => ({
				content: [
					{ type: "text", text: "ok" },
					{ type: "text", text: JSON.stringify(rows) },
				],
			}),
		};
		const gen = module.useTool(
			{
				toolName: "srv-query",
				connectorName: "srv",
				protocol: CONNECTOR_PROTOCOL_TYPE.MCP,
			},
			{},
			{ userId: "client-agent", threadId: "a2a-thread" },
		);
		const events = [];
		let step = await gen.next();
		while (!step.done) {
			events.push(step.value);
			step = await gen.next();
		}

		// The result fits the model's budget: saved as a file and read whole.
		expect(step.value).toContain('"rows": 5000');
		expect(step.value).toContain('"text": "ok"');
		expect(step.value).toContain("4999,49990");
		expect(events).toHaveLength(1);
		const produced = events[0].data as ArtifactContentPart;
		expect(produced).toMatchObject({
			name: "srv-query-result-1.csv",
			mimeType: "text/csv",
		});

		// Peer -> caller: link only, issued to the artifact's owner.
		const peerService = new ArtifactService(peer);
		const [shared] = await peerService.shareArtifactParts("client-agent", [
			produced,
		]);
		expect(shared.downloadUrl).toMatch(/^file:\/\//);

		// Caller: the file becomes the end user's own artifact, complete.
		const caller = agent();
		const callerService = new ArtifactService(caller);
		const imported = await callerService.importSharedArtifact(
			"user-1",
			"chat-thread",
			// as sent over A2A: the link, without the text
			{ ...shared, previewText: undefined },
		);
		expect(imported.artifactId).not.toBe(produced.artifactId);
		expect(imported.downloadUrl).toBe(
			`/api/artifacts/${imported.artifactId}/download`,
		);
		// read by the caller from the file itself, to the last row
		expect(imported.previewText).toMatch(/^# srv-query-result-1\.csv\n\nid,amount/);
		expect(imported.previewText).toMatch(/4999,49990$/);
		const download = await callerService.openDownload(
			"user-1",
			imported.artifactId,
		);
		const lines = decode(download.body).trimEnd().split("\r\n");
		expect(lines).toHaveLength(5_001);
		expect(lines[5_000]).toBe("4999,49990");
		await expect(
			callerService.openDownload("someone-else", imported.artifactId),
		).rejects.toMatchObject({ status: 403 });
		await expect(
			caller.getStore().listByThread?.("chat-thread"),
		).resolves.toHaveLength(1);
	});

	it("keeps small results inline and falls back to the peer reference when a link cannot be opened", async () => {
		jest.mocked(getArtifactModule).mockReturnValue(agent());
		const module = new MCPModule();
		module.addMCPConnector({ srv: {} as any });
		(module as any).mcpConnectors.get("srv").client = {
			callTool: async () => ({ content: [{ type: "text", text: "[1,2,3]" }] }),
		};
		const gen = module.useTool(
			{
				toolName: "srv-query",
				connectorName: "srv",
				protocol: CONNECTOR_PROTOCOL_TYPE.MCP,
			},
			{},
		);
		let step = await gen.next();
		expect(step.done).toBe(true);
		expect(step.value).toContain("[1,2,3]");

		const foreign: ArtifactContentPart = {
			kind: "artifact",
			artifactId: "remote-1",
			name: "r.csv",
			mimeType: "text/csv",
			downloadUrl: "https://elsewhere.example/r.csv",
		};
		await expect(
			new ArtifactService(agent()).importSharedArtifact("user-1", "t", foreign),
		).resolves.toBe(foreign);
	});
});

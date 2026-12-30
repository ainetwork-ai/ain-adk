/**
 * End to end: an A2AModule with a private key calls a real AINAgent with
 * wallet auth over real HTTP; the signing fetch meets the verifying
 * middleware. Only the query service behind /a2a is stubbed.
 */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { container } from "@/container";
import { AINAgent } from "@/index";
import {
	A2AModule,
	type AuthModule,
	type MemoryModule,
	type ModelModule,
} from "@/modules";
import type { QueryService } from "@/services/query.service";
import { loggers } from "@/utils/logger";

// Public development accounts #0 (trusted) and #1 (not trusted) of Hardhat/Anvil.
const KEY =
	"0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";
const ADDRESS = "0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266";
const OTHER_KEY =
	"0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d";

describe("A2A wallet auth end to end", () => {
	let server: Server;
	let baseUrl: string;
	let calls: Array<{ userId: string; threadId?: string }>;

	beforeAll(async () => {
		server = createServer();
		await new Promise<void>((resolve) =>
			server.listen(0, "127.0.0.1", resolve),
		);
		baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	});

	afterAll(async () => {
		await new Promise((resolve) => server.close(resolve));
	});

	beforeEach(() => {
		container.reset();
		calls = [];
		jest.spyOn(container, "getQueryService").mockReturnValue({
			handleQuery: (meta: { userId: string; threadId?: string }) => {
				calls.push(meta);
				return (async function* () {
					yield { event: "text_chunk", data: { delta: "pong" } };
				})();
			},
		} as unknown as QueryService);
		for (const logger of [loggers.a2a, loggers.server, loggers.http]) {
			jest.spyOn(logger, "info").mockReturnValue(logger);
			jest.spyOn(logger, "warn").mockReturnValue(logger);
			jest.spyOn(logger, "error").mockReturnValue(logger);
		}

		const agent = new AINAgent(
			{ name: "receiver", description: "receiver", url: baseUrl },
			{
				authModule: {} as AuthModule,
				modelModule: {} as ModelModule,
				memoryModule: {
					getDocumentMemory: () => undefined,
					getScheduleRunMemory: () => undefined,
				} as unknown as MemoryModule,
				a2aModule: new A2AModule({
					auth: "wallet",
					trustedAgents: [ADDRESS],
				}),
			},
		);
		server.removeAllListeners("request");
		server.on("request", agent.app);
	});

	afterEach(() => {
		jest.restoreAllMocks();
		container.reset();
	});

	const ask = async (module: A2AModule) => {
		await module.addA2AConnector({ receiver: baseUrl });
		const gen = module.sendTask({
			connectorName: "receiver",
			message: "ping",
			threadId: "thread-e2e",
		});
		let r = await gen.next();
		while (!r.done) r = await gen.next();
		return r.value;
	};

	it("a trusted key gets an answer and owns the thread by its address", async () => {
		const result = await ask(new A2AModule({ auth: "wallet", privateKey: KEY }));
		expect(result).toContain("pong");
		expect(calls).toEqual([
			expect.objectContaining({ userId: ADDRESS, threadId: "thread-e2e" }),
		]);
	});

	it("an untrusted key is refused", async () => {
		await expect(ask(new A2AModule({ auth: "wallet", privateKey: OTHER_KEY }))).rejects.toThrow(
			/401/,
		);
		expect(calls).toHaveLength(0);
	});

	it("a caller without a key is refused", async () => {
		await expect(ask(new A2AModule())).rejects.toThrow(/401/);
		expect(calls).toHaveLength(0);
	});
});

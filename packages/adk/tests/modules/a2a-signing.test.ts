import { A2AModule } from "@/modules/a2a/a2a.module";
import { verifyA2AToken } from "@/utils/a2a-auth";
import { loggers } from "@/utils/logger";

// Public development account #0 of Hardhat/Anvil.
const KEY = "ac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";
const ADDRESS = "0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266";

const BASE = "http://peer.test";
const A2A_URL = "http://peer.test/a2a";

type Call = { url: string; init?: RequestInit };

/** Fakes a peer agent: serves its card, answers every POST with one completed event. */
const fakePeer = (cardOverrides: Record<string, unknown> = {}) => {
	const calls: Call[] = [];
	jest
		.spyOn(globalThis, "fetch")
		.mockImplementation(async (input, init?: RequestInit) => {
			const url = input instanceof Request ? input.url : String(input);
			calls.push({ url, init });
			if (url.endsWith("/.well-known/agent-card.json")) {
				return Response.json({
					name: "peer",
					description: "peer agent",
					version: "1.0.0",
					protocolVersion: "0.3.0",
					url: A2A_URL,
					capabilities: { streaming: true },
					defaultInputModes: ["text"],
					defaultOutputModes: ["text"],
					skills: [],
					...cardOverrides,
				});
			}
			const { id } = JSON.parse(String(init?.body));
			const event = {
				jsonrpc: "2.0",
				id,
				result: {
					kind: "status-update",
					taskId: "task-1",
					contextId: "thread-1",
					status: {
						state: "completed",
						message: {
							kind: "message",
							role: "agent",
							messageId: "r1",
							parts: [{ kind: "text", text: "done" }],
						},
					},
					final: true,
				},
			};
			return new Response(`data: ${JSON.stringify(event)}\n\n`, {
				headers: { "Content-Type": "text/event-stream" },
			});
		});
	return calls;
};

const send = async (module: A2AModule) => {
	await module.addA2AConnector({ peer: BASE });
	const gen = module.sendTask({
		connectorName: "peer",
		message: "hello",
		threadId: "thread-1",
	});
	let r = await gen.next();
	while (!r.done) r = await gen.next();
	return r.value;
};

const header = (call: Call) =>
	new Headers(call.init?.headers).get("authorization");

describe("A2AModule request signing", () => {
	beforeEach(() => {
		jest.spyOn(loggers.a2a, "warn").mockReturnValue(loggers.a2a);
	});

	afterEach(() => {
		jest.restoreAllMocks();
	});

	it("with a key, signs each POST for its URL and body, and sends its address as agentId", async () => {
		const calls = fakePeer();
		const result = await send(new A2AModule({ auth: "wallet", privateKey: KEY }));
		expect(result).toContain("done");

		const card = calls.find((c) => c.url.includes("agent-card"));
		const post = calls.find((c) => c.init?.method === "POST");
		expect(card && header(card)).toBeNull();
		expect(post?.url).toBe(A2A_URL);

		const auth = post && header(post);
		expect(auth).toMatch(/^Bearer adk1\./);
		const token = String(auth).slice("Bearer ".length);
		expect(
			verifyA2AToken(token, {
				aud: A2A_URL,
				body: Buffer.from(String(post?.init?.body)),
				trustedAgents: new Set([ADDRESS]),
			}),
		).toBe(ADDRESS);

		const body = JSON.parse(String(post?.init?.body));
		expect(body.params.message.metadata.agentId).toBe(ADDRESS);
	});

	it("without a key, sends no token and keeps a random agentId", async () => {
		const calls = fakePeer();
		await send(new A2AModule());
		const post = calls.find((c) => c.init?.method === "POST");
		expect(post && header(post)).toBeNull();
		const body = JSON.parse(String(post?.init?.body));
		expect(body.params.message.metadata.agentId).not.toBe(ADDRESS);
		expect(typeof body.params.message.metadata.agentId).toBe("string");
	});

	it("accepts a key with a 0x prefix and rejects a malformed key", () => {
		expect(
			new A2AModule({ auth: "wallet", privateKey: `0x${KEY}` }).getMessagePayload(
				"q",
				"t",
				"peer",
			).metadata?.agentId,
		).toBe(ADDRESS);
		expect(() => new A2AModule({ auth: "wallet", privateKey: "0x1234" })).toThrow(
			/private key/,
		);
	});

	it("with a key, refuses a peer that offers only another transport instead of sending unsigned", async () => {
		const calls = fakePeer({
			preferredTransport: "HTTP+JSON",
			url: "http://peer.test/rest",
		});
		await expect(send(new A2AModule({ auth: "wallet", privateKey: KEY }))).rejects.toThrow(
			/No compatible transport/,
		);
		expect(calls.filter((c) => c.init?.method === "POST")).toHaveLength(0);
	});

	it("with a key, uses the peer's JSON-RPC interface when it prefers another transport", async () => {
		const calls = fakePeer({
			preferredTransport: "HTTP+JSON",
			url: "http://peer.test/rest",
			additionalInterfaces: [{ transport: "JSONRPC", url: A2A_URL }],
		});
		await send(new A2AModule({ auth: "wallet", privateKey: KEY }));
		const posts = calls.filter((c) => c.init?.method === "POST");
		expect(posts.length).toBeGreaterThan(0);
		for (const post of posts) {
			expect(post.url).toBe(A2A_URL);
			expect(header(post)).toMatch(/^Bearer adk1\./);
		}
	});

	it("without a key but with trustedAgents, sends unsigned", async () => {
		const calls = fakePeer();
		await send(new A2AModule({ auth: "wallet", trustedAgents: [ADDRESS] }));
		const post = calls.find((c) => c.init?.method === "POST");
		expect(post && header(post)).toBeNull();
	});
});

describe("A2AModule receive configuration", () => {
	const CHECKSUM = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266";

	it.each([
		["no options", undefined, undefined],
		["{}", {}, undefined],
		['auth "none"', { auth: "none" }, { auth: "none" }],
		["a key only", { auth: "wallet", privateKey: KEY }, undefined],
		["an empty trustedAgents", { auth: "wallet", privateKey: KEY, trustedAgents: [] }, undefined],
		[
			"trustedAgents",
			{ auth: "wallet", trustedAgents: [CHECKSUM] },
			{ auth: "wallet", trustedAgents: [CHECKSUM] },
		],
		[
			"a key and trustedAgents",
			{ auth: "wallet", privateKey: KEY, trustedAgents: [CHECKSUM] },
			{ auth: "wallet", trustedAgents: [CHECKSUM] },
		],
	])("with %s, receives as %j", (_name, options, expected) => {
		// biome-ignore lint/suspicious/noExplicitAny: table of option shapes
		expect(new A2AModule(options as any).getReceiveConfig()).toEqual(expected);
	});

	it.each([
		["null", null, /Invalid A2AModule options/],
		["a string", "wallet", /Invalid A2AModule options/],
		["an array", [], /Invalid A2AModule options/],
		["an unknown auth", { auth: "token" }, /Invalid auth "token"/],
		["wallet with nothing", { auth: "wallet" }, /privateKey or a non-empty trustedAgents/],
		["wallet with only []", { auth: "wallet", trustedAgents: [] }, /privateKey or a non-empty trustedAgents/],
		["a non-array trustedAgents", { auth: "wallet", trustedAgents: "0xabc" }, /trustedAgents must be an array/],
		["a malformed address", { auth: "wallet", trustedAgents: ["0x1234"] }, /Invalid address in trustedAgents/],
		["none with a key", { auth: "none", privateKey: KEY }, /auth "none" takes no privateKey or trustedAgents/],
		["none with trustedAgents", { auth: "none", trustedAgents: [ADDRESS] }, /auth "none" takes no privateKey or trustedAgents/],
		["the removed { privateKey } form", { privateKey: KEY }, /auth: "wallet", privateKey/],
	])("rejects %s with a clear error", (_name, options, message) => {
		// biome-ignore lint/suspicious/noExplicitAny: a JavaScript caller
		expect(() => new A2AModule(options as any)).toThrow(message);
	});

	it("makes auth none with a key a type error", () => {
		// @ts-expect-error auth "none" takes no privateKey
		expect(() => new A2AModule({ auth: "none", privateKey: KEY })).toThrow();
	});
});

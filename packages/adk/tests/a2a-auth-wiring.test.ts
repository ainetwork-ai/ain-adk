import request from "supertest";
import { container } from "@/container";
import { AINAgent } from "@/index";
import type { AuthModule, MemoryModule, ModelModule } from "@/modules";
import type { QueryService } from "@/services/query.service";
import { signA2AToken } from "@/utils/a2a-auth";
import { loggers } from "@/utils/logger";

// Public development account #0 of Hardhat/Anvil.
const KEY =
	"0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";
const ADDRESS = "0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266";
const CHECKSUM_ADDRESS = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266";

const MANIFEST = {
	name: "t",
	description: "t",
	url: "https://agent.example",
};
const AUD = "https://agent.example/a2a";

function fakeModules() {
	const authModule = {
		authenticate: async () => ({ isAuthenticated: true, userId: "u1" }),
	} as unknown as AuthModule;
	const modelModule = {} as unknown as ModelModule;
	const memoryModule = {
		getDocumentMemory: () => undefined,
		getUserWorkflowMemory: () => undefined,
		getScheduleRunMemory: () => undefined,
		initialize: async () => undefined,
	} as unknown as MemoryModule;
	return { authModule, modelModule, memoryModule };
}

const rpcBody = (agentId = "spoofed-user") =>
	JSON.stringify({
		jsonrpc: "2.0",
		id: 1,
		method: "message/send",
		params: {
			message: {
				kind: "message",
				messageId: "m1",
				role: "user",
				contextId: "thread-1",
				metadata: { agentId, type: "CHAT" },
				parts: [{ kind: "text", text: "hello" }],
			},
		},
	});

describe("AINAgent /a2a authentication", () => {
	let calls: Array<{ userId: string; threadId?: string }>;
	let infoSpy: jest.SpyInstance;
	let warnSpy: jest.SpyInstance;

	beforeEach(() => {
		container.reset();
		calls = [];
		jest.spyOn(container, "getQueryService").mockReturnValue({
			handleQuery: (meta: { userId: string; threadId?: string }) => {
				calls.push(meta);
				return (async function* () {
					yield { event: "text_chunk", data: { delta: "ok" } };
				})();
			},
		} as unknown as QueryService);
		infoSpy = jest.spyOn(loggers.a2a, "info").mockReturnValue(loggers.a2a);
		warnSpy = jest.spyOn(loggers.a2a, "warn").mockReturnValue(loggers.a2a);
		jest.spyOn(loggers.server, "info").mockReturnValue(loggers.server);
	});

	afterEach(() => {
		jest.restoreAllMocks();
		container.reset();
	});

	const post = (
		agent: AINAgent,
		body: string,
		authorization?: string,
		contentType = "application/json",
	) => {
		const r = request(agent.app).post("/a2a").set("Content-Type", contentType);
		if (authorization) r.set("Authorization", authorization);
		return r.send(body);
	};

	describe("default (no a2a option)", () => {
		it("does not mount /a2a and logs how to open it", async () => {
			const agent = new AINAgent(MANIFEST, fakeModules());
			const r = await post(agent, rpcBody());
			expect(r.status).toBe(404);
			expect(calls).toHaveLength(0);
			expect(infoSpy).toHaveBeenCalledWith(expect.stringContaining("closed"));
		});

		it("still serves the agent card", async () => {
			const agent = new AINAgent(MANIFEST, fakeModules());
			const r = await request(agent.app).get("/.well-known/agent-card.json");
			expect(r.status).toBe(200);
			expect(r.body.url).toBe(AUD);
		});
	});

	describe('auth: "none"', () => {
		it("lets the request through with the caller-supplied identity and warns", async () => {
			const agent = new AINAgent(MANIFEST, fakeModules(), {
				a2a: { auth: "none" },
			});
			expect(warnSpy).toHaveBeenCalledTimes(1);
			const r = await post(agent, rpcBody("caller-said"));
			expect(r.status).toBe(200);
			expect(calls).toEqual([
				expect.objectContaining({ userId: "caller-said", threadId: "thread-1" }),
			]);
		});

		it("keeps tasks shared between callers, as before", async () => {
			const agent = new AINAgent(MANIFEST, fakeModules(), {
				a2a: { auth: "none" },
			});
			const sent = await post(agent, rpcBody("one-caller"));
			const taskId = sent.body.result.id;
			const got = await post(
				agent,
				JSON.stringify({
					jsonrpc: "2.0",
					id: 2,
					method: "tasks/get",
					params: { id: taskId },
				}),
			);
			expect(got.body.result?.id).toBe(taskId);
		});

		it("is not mounted without a valid manifest url, and says why", async () => {
			const agent = new AINAgent(
				{ name: "t", description: "t" },
				fakeModules(),
				{ a2a: { auth: "none" } },
			);
			const r = await post(agent, rpcBody());
			expect(r.status).toBe(404);
			expect(warnSpy).toHaveBeenCalledWith(
				expect.stringContaining("manifest.url"),
			);
		});
	});

	describe('auth: "wallet"', () => {
		const walletAgent = (trustedAgents = [CHECKSUM_ADDRESS]) =>
			new AINAgent(MANIFEST, fakeModules(), {
				a2a: { auth: "wallet", trustedAgents },
			});
		const bearer = (body: string, aud = AUD) =>
			`Bearer ${signA2AToken({ privateKey: KEY, aud, body })}`;

		it("rejects a request without a token with 401", async () => {
			const r = await post(walletAgent(), rpcBody());
			expect(r.status).toBe(401);
			expect(r.body).toEqual({ error: "Unauthorized", reason: "missing_token" });
			expect(calls).toHaveLength(0);
		});

		it.each([
			["another scheme", "Basic abc"],
			["a malformed token", "Bearer adk1.abc.def"],
		])("rejects %s with 401", async (_name, header) => {
			const r = await post(walletAgent(), rpcBody(), header);
			expect(r.status).toBe(401);
			expect(calls).toHaveLength(0);
		});

		it("rejects a valid token for another body", async () => {
			const r = await post(walletAgent(), rpcBody(), bearer(rpcBody("other")));
			expect(r.status).toBe(401);
			expect(r.body.reason).toBe("body_mismatch");
		});

		it("rejects a valid token for another audience", async () => {
			const body = rpcBody();
			const r = await post(
				walletAgent(),
				body,
				bearer(body, "https://agent.example/a2a/"),
			);
			expect(r.status).toBe(401);
			expect(r.body.reason).toBe("wrong_audience");
		});

		it("rejects a signer that is not trusted", async () => {
			const body = rpcBody();
			const r = await post(
				walletAgent(["0x70997970C51812dc3A010C7d01b50e0d17dc79C8"]),
				body,
				bearer(body),
			);
			expect(r.status).toBe(401);
			expect(r.body.reason).toBe("untrusted");
		});

		it("uses the verified address as the user id, not metadata.agentId", async () => {
			const body = rpcBody("someone-else");
			const r = await post(walletAgent(), body, bearer(body));
			expect(r.status).toBe(200);
			expect(r.body.result?.status?.state).toBe("completed");
			expect(calls).toEqual([
				expect.objectContaining({ userId: ADDRESS, threadId: "thread-1" }),
			]);
		});

		it("rejects a body that was not parsed as JSON", async () => {
			const body = rpcBody();
			const r = await post(walletAgent(), body, bearer(body), "text/plain");
			expect(r.status).toBe(401);
			expect(calls).toHaveLength(0);
		});

		it("guards every method under /a2a", async () => {
			const r = await request(walletAgent().app).get("/a2a");
			expect(r.status).toBe(401);
		});

		it("rejects a malformed trusted address at construction", () => {
			expect(() => walletAgent(["0x1234"])).toThrow(/trustedAgents/);
			expect(
				() =>
					new AINAgent(MANIFEST, fakeModules(), {
						// biome-ignore lint/suspicious/noExplicitAny: a JavaScript caller
						a2a: { auth: "wallet" } as any,
					}),
			).toThrow(/trustedAgents/);
		});

		it.each([
			["null", null],
			["a string", "wallet"],
			["a number", 1],
			["an array", []],
		])("rejects a2a set to %s with a clear error", (_name, value) => {
			expect(
				() =>
					new AINAgent(MANIFEST, fakeModules(), {
						// biome-ignore lint/suspicious/noExplicitAny: a JavaScript caller
						a2a: value as any,
					}),
			).toThrow(/Invalid options\.a2a/);
		});

		it("rejects an unknown auth mode at construction", () => {
			expect(
				() =>
					new AINAgent(MANIFEST, fakeModules(), {
						// biome-ignore lint/suspicious/noExplicitAny: a JavaScript caller
						a2a: { auth: "token" } as any,
					}),
			).toThrow(/a2a.auth/);
		});
	});

	describe("raw body retention", () => {
		/** A route added after construction that reports whether the raw body was kept. */
		const probe = (agent: AINAgent, path: string) => {
			agent.app.post(path, (req, res) => {
				res.json({ kept: Boolean((req as { rawBody?: Buffer }).rawBody) });
			});
			return request(agent.app)
				.post(path)
				.set("Content-Type", "application/json")
				.send('{"a":1}');
		};

		it("is not kept for other routes under wallet auth", async () => {
			const agent = new AINAgent(MANIFEST, fakeModules(), {
				a2a: { auth: "wallet", trustedAgents: [ADDRESS] },
			});
			expect((await probe(agent, "/probe")).body).toEqual({ kept: false });
			expect((await probe(agent, "/a2a-probe")).body).toEqual({ kept: false });
		});

		it("is not kept without wallet auth, even on /a2a", async () => {
			const agent = new AINAgent(MANIFEST, fakeModules(), {
				a2a: { auth: "none" },
			});
			expect((await probe(agent, "/a2a/probe")).body).toEqual({ kept: false });
		});

		it.each(["/a2a", "/A2A", "/a2a/", "/a2a?x=1"])(
			"is kept for %s under wallet auth (the request verifies)",
			async (path) => {
				const agent = new AINAgent(MANIFEST, fakeModules(), {
					a2a: { auth: "wallet", trustedAgents: [ADDRESS] },
				});
				const body = rpcBody();
				const token = signA2AToken({ privateKey: KEY, aud: AUD, body });
				const r = await request(agent.app)
					.post(path)
					.set("Content-Type", "application/json")
					.set("Authorization", `Bearer ${token}`)
					.send(body);
				expect(r.status).toBe(200);
			},
		);
	});
});

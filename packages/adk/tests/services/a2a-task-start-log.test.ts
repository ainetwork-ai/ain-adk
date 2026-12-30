import { A2AService } from "@/services/a2a.service";
import { AinHttpError } from "@/types/agent";
import type { QueryService } from "@/services/query.service";
import { loggers } from "@/utils/logger";

const makeRequestContext = () =>
	({
		userMessage: {
			kind: "message",
			messageId: "m1",
			role: "user",
			contextId: "thread-e2bee4bd",
			metadata: { agentId: "agent-1", type: "CHAT" },
			parts: [{ kind: "text", text: "analyze daily sales" }],
		},
		task: undefined,
		// biome-ignore lint/suspicious/noExplicitAny: minimal A2A SDK stub
	}) as any;

describe("A2AService task start logging", () => {
	it("logs task receipt before query handling starts, so a hang leaves a trace", async () => {
		const infoSpy = jest
			.spyOn(loggers.server, "info")
			.mockReturnValue(loggers.server);

		let handleQueryCalled = false;
		const queryService = {
			// biome-ignore lint/suspicious/noExplicitAny: test stub
			handleQuery: (..._args: any[]) => {
				handleQueryCalled = true;
				expect(infoSpy).toHaveBeenCalledWith(
					expect.stringContaining("started"),
					expect.objectContaining({ threadId: "thread-e2bee4bd" }),
				);
				return (async function* () {
					yield { event: "text_chunk", data: { delta: "ok" } };
				})();
			},
		} as unknown as QueryService;

		const service = new A2AService(queryService);
		const eventBus = { publish: jest.fn() };
		// biome-ignore lint/suspicious/noExplicitAny: minimal event bus stub
		await service.execute(makeRequestContext(), eventBus as any);

		expect(handleQueryCalled).toBe(true);
		infoSpy.mockRestore();
	});
});

describe("A2AService failure status", () => {
	it("does not send the internal error message to the caller", async () => {
		const errorSpy = jest
			.spyOn(loggers.server, "error")
			.mockReturnValue(loggers.server);
		jest.spyOn(loggers.server, "info").mockReturnValue(loggers.server);
		const queryService = {
			handleQuery: () =>
				// biome-ignore lint/correctness/useYield: fails before any event
				(async function* () {
					throw new Error("connect ECONNREFUSED db.internal:27017");
				})(),
		} as unknown as QueryService;
		const published: unknown[] = [];
		await new A2AService(queryService).execute(
			{ ...makeRequestContext(), taskId: "t1" },
			// biome-ignore lint/suspicious/noExplicitAny: minimal event bus stub
			{ publish: (e: unknown) => published.push(e) } as any,
		);
		const failed = JSON.stringify(published.at(-1));
		expect(failed).toContain('"state":"failed"');
		expect(failed).not.toContain("db.internal");
		expect(errorSpy.mock.calls[0][1].message).toContain("db.internal");
		jest.restoreAllMocks();
	});
});

describe("A2AService abort", () => {
	it("publishes nothing after canceled once the task is aborted", async () => {
		jest.spyOn(loggers.server, "info").mockReturnValue(loggers.server);
		let service!: A2AService;
		const queryService = {
			handleQuery: () =>
				(async function* () {
					yield { event: "text_chunk", data: { delta: "part" } };
					service.abortTask("t2");
					yield { event: "text_chunk", data: { delta: "more" } };
				})(),
		} as unknown as QueryService;
		service = new A2AService(queryService);
		const states: string[] = [];
		await service.execute(
			{ ...makeRequestContext(), taskId: "t2" },
			{
				publish: (e: { kind: string; status?: { state: string } }) =>
					states.push(e.status?.state ?? e.kind),
				// biome-ignore lint/suspicious/noExplicitAny: minimal event bus stub
			} as any,
		);
		expect(states.at(-1)).toBe("canceled");
		expect(states).not.toContain("completed");
		jest.restoreAllMocks();
	});
});

describe("A2AService failure text", () => {
	it("shows an AinHttpError's message", async () => {
		jest.spyOn(loggers.server, "info").mockReturnValue(loggers.server);
		jest.spyOn(loggers.server, "error").mockReturnValue(loggers.server);
		const queryService = {
			handleQuery: () =>
				// biome-ignore lint/correctness/useYield: fails before any event
				(async function* () {
					throw new AinHttpError(403, "No permission for this thread");
				})(),
		} as unknown as QueryService;
		const published: unknown[] = [];
		await new A2AService(queryService).execute(
			{ ...makeRequestContext(), taskId: "t3" },
			// biome-ignore lint/suspicious/noExplicitAny: minimal event bus stub
			{ publish: (e: unknown) => published.push(e) } as any,
		);
		expect(JSON.stringify(published.at(-1))).toContain(
			"Agent error: No permission for this thread",
		);
		jest.restoreAllMocks();
	});
});

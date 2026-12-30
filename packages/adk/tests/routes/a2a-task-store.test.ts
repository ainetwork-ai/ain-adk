import type { Task } from "@a2a-js/sdk";
import { ServerCallContext } from "@a2a-js/sdk/server";
import { OwnedTaskStore } from "@/routes/a2a.routes";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const T0 = 1_800_000_000_000;

const as = (userName: string) =>
	new ServerCallContext(undefined, { isAuthenticated: true, userName });

const task = (
	id: string,
	state: Task["status"]["state"] = "completed",
): Task => ({
	kind: "task",
	id,
	contextId: "c",
	status: { state },
	history: [
		{ kind: "message", messageId: id, role: "user", parts: [{ kind: "text", text: "q" }] },
	],
});

describe("OwnedTaskStore eviction", () => {
	let now: number;

	beforeEach(() => {
		now = T0;
		jest.spyOn(Date, "now").mockImplementation(() => now);
	});

	afterEach(() => {
		jest.restoreAllMocks();
	});

	it("drops a finished task not saved for more than an hour, with its owner record", async () => {
		const store = new OwnedTaskStore();
		await store.save(task("old"), as("x"));
		now = T0 + HOUR + MINUTE;
		await store.save(task("new"), as("x"));
		expect(await store.load("old", as("x"))).toBeUndefined();
		// The owner record went too: the id is free for another caller.
		await store.save(task("old"), as("y"));
		expect(await store.load("old", as("y"))).toBeDefined();
		expect(await store.load("old", as("x"))).toBeUndefined();
	});

	it.each(["failed", "canceled", "rejected"] as const)(
		"drops a %s task after an hour too",
		async (state) => {
			const store = new OwnedTaskStore();
			await store.save(task("old", state), as("x"));
			now = T0 + HOUR + MINUTE;
			await store.save(task("new"), as("x"));
			expect(await store.load("old", as("x"))).toBeUndefined();
		},
	);

	it("keeps an unfinished task for 24 hours after its last save", async () => {
		const store = new OwnedTaskStore();
		await store.save(task("waiting", "input-required"), as("x"));
		await store.save(task("running", "working"), as("x"));
		now = T0 + 23 * HOUR;
		await store.save(task("trigger-1"), as("x"));
		expect(await store.load("waiting", as("x"))).toBeDefined();
		expect(await store.load("running", as("x"))).toBeDefined();
		now = T0 + 24 * HOUR + MINUTE;
		await store.save(task("trigger-2"), as("x"));
		expect(await store.load("waiting", as("x"))).toBeUndefined();
		expect(await store.load("running", as("x"))).toBeUndefined();
	});

	it("keeps a task saved within the last hour", async () => {
		const store = new OwnedTaskStore();
		await store.save(task("old"), as("x"));
		now = T0 + 30 * MINUTE;
		await store.save(task("recent"), as("x"));
		now = T0 + HOUR + MINUTE;
		await store.save(task("trigger"), as("x"));
		expect(await store.load("old", as("x"))).toBeUndefined();
		expect(await store.load("recent", as("x"))).toBeDefined();
	});

	it("never evicts a task that keeps being saved", async () => {
		const store = new OwnedTaskStore();
		for (let i = 0; i <= 6; i++) {
			now = T0 + i * 30 * MINUTE;
			await store.save(task("busy"), as("x"));
			await store.save(task(`other-${i}`), as("x"));
		}
		expect(await store.load("busy", as("x"))).toBeDefined();
		expect(await store.load("other-0", as("x"))).toBeUndefined();
	});

	it("returns copies, like the SDK's in-memory store", async () => {
		const store = new OwnedTaskStore();
		const saved = task("t", "working");
		await store.save(saved, as("x"));
		saved.status = { state: "completed" };
		const loaded = await store.load("t", as("x"));
		expect(loaded?.status.state).toBe("working");
		if (loaded) loaded.status = { state: "failed" };
		expect((await store.load("t", as("x")))?.status.state).toBe("working");
	});
});

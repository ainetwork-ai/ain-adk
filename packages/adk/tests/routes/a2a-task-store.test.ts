import type { Task } from "@a2a-js/sdk";
import { ServerCallContext } from "@a2a-js/sdk/server";
import { OwnedTaskStore } from "@/routes/a2a.routes";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const T0 = 1_800_000_000_000;

const as = (userName: string) =>
	new ServerCallContext(undefined, { isAuthenticated: true, userName });

const task = (id: string, text = "q"): Task => ({
	kind: "task",
	id,
	contextId: "c",
	status: { state: "working" },
	history: [
		{ kind: "message", messageId: id, role: "user", parts: [{ kind: "text", text }] },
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

	it("drops a task not saved for more than an hour, with its owner record", async () => {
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
		const saved = task("t");
		await store.save(saved, as("x"));
		saved.status = { state: "completed" };
		const loaded = await store.load("t", as("x"));
		expect(loaded?.status.state).toBe("working");
		if (loaded) loaded.status = { state: "failed" };
		expect((await store.load("t", as("x")))?.status.state).toBe("working");
	});
});

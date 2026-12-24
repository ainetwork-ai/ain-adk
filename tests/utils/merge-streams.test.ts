import { mergeGenerators } from "@/utils/merge-streams";

function deferred() {
	let resolve!: () => void;
	const promise = new Promise<void>((r) => {
		resolve = r;
	});
	return { promise, resolve };
}

const flush = () => new Promise((r) => setImmediate(r));

describe("mergeGenerators", () => {
	it("yields events in arrival order and returns results in input order", async () => {
		const slowGate = deferred();
		const fastGate = deferred();
		async function* slow() {
			await slowGate.promise;
			yield "slow-1";
			return "slow-result";
		}
		async function* fast() {
			yield "fast-1";
			await fastGate.promise;
			yield "fast-2";
			return "fast-result";
		}

		const events: string[] = [];
		const merged = mergeGenerators([slow(), fast()]);
		const done = (async () => {
			let step = await merged.next();
			while (!step.done) {
				events.push(step.value);
				step = await merged.next();
			}
			return step.value;
		})();

		await flush();
		expect(events).toEqual(["fast-1"]);
		slowGate.resolve();
		await flush();
		expect(events).toEqual(["fast-1", "slow-1"]);
		fastGate.resolve();

		expect(await done).toEqual(["slow-result", "fast-result"]);
		expect(events).toEqual(["fast-1", "slow-1", "fast-2"]);
	});

	it("propagates a generator error after the others finish yielding", async () => {
		const gate = deferred();
		async function* failing(): AsyncGenerator<string, string> {
			yield "fail-1";
			throw new Error("boom");
		}
		async function* other() {
			yield "other-1";
			await gate.promise;
			yield "other-2";
			return "other-result";
		}

		const events: string[] = [];
		const merged = mergeGenerators([failing(), other()]);
		const done = (async () => {
			for await (const event of merged) events.push(event);
		})();

		await flush();
		gate.resolve();

		await expect(done).rejects.toThrow("boom");
		expect(events).toEqual(["fail-1", "other-1", "other-2"]);
	});

	it("closes unfinished generators when the consumer stops early", async () => {
		const gate = deferred();
		const closed: string[] = [];
		const after: string[] = [];
		async function* ready() {
			try {
				yield "ready-1";
				yield "ready-2";
				after.push("ready");
			} finally {
				closed.push("ready");
			}
		}
		async function* waiting() {
			try {
				await gate.promise;
				yield "waiting-1";
				after.push("waiting");
			} finally {
				closed.push("waiting");
			}
		}

		const merged = mergeGenerators([ready(), waiting()]);
		expect(await merged.next()).toEqual({ value: "ready-1", done: false });
		await merged.return([]);
		await flush();
		expect(closed).toEqual(["ready"]);

		gate.resolve();
		await flush();
		expect(closed).toEqual(["ready", "waiting"]);
		expect(after).toEqual([]);
	});
});

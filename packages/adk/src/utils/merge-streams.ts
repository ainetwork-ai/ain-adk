type Pulled<T, R> =
	| { index: number; ok: true; step: IteratorResult<T, R> }
	| { index: number; ok: false; error: unknown };

/**
 * Runs generators concurrently. Events are yielded in arrival order; the
 * return value is each generator's return value in input order. If one
 * throws, the others are drained to completion first, then the first error
 * is rethrown (events already yielded stay yielded). If the consumer stops
 * early, every unfinished generator is closed (`return()`), not awaited.
 */
export async function* mergeGenerators<T, R>(
	gens: AsyncGenerator<T, R, unknown>[],
): AsyncGenerator<T, R[], unknown> {
	const results = new Array<R>(gens.length);
	const pending = new Map<number, Promise<Pulled<T, R>>>();
	const pull = (index: number) =>
		pending.set(
			index,
			gens[index].next().then(
				(step): Pulled<T, R> => ({ index, ok: true, step }),
				(error): Pulled<T, R> => ({ index, ok: false, error }),
			),
		);
	let failure: { error: unknown } | undefined;

	gens.forEach((_, index) => pull(index));
	try {
		while (pending.size > 0) {
			const pulled = await Promise.race(pending.values());
			if (!pulled.ok) {
				pending.delete(pulled.index);
				failure ??= { error: pulled.error };
			} else if (pulled.step.done) {
				pending.delete(pulled.index);
				results[pulled.index] = pulled.step.value;
			} else {
				yield pulled.step.value;
				pull(pulled.index);
			}
		}
	} finally {
		// Non-empty only when the consumer stopped early.
		for (const index of pending.keys()) {
			gens[index].return(undefined as R).catch(() => {});
		}
	}

	if (failure) throw failure.error;
	return results;
}

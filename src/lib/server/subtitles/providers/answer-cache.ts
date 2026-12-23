/**
 * Answers of a site that the next episodes of the same series ask for again.
 *
 * A run over a season looks the series up for each episode. Asking once keeps
 * the provider below the rate its site allows.
 */
export class AnswerCache<T> {
	private readonly answers = new Map<string, { answer: Promise<T>; at: number }>();

	constructor(
		private readonly ttlMs: number,
		private readonly maxEntries = 50
	) {}

	/** The kept answer, or that of `ask`. A failed one is not kept. */
	async get(key: string, ask: () => Promise<T>): Promise<T> {
		const kept = this.answers.get(key);
		if (kept && Date.now() - kept.at < this.ttlMs) return kept.answer;

		const entry = { answer: ask(), at: Date.now() };
		this.answers.delete(key);
		this.answers.set(key, entry);
		// Oldest first: a Map iterates in the order of insertion.
		for (const oldest of this.answers.keys()) {
			if (this.answers.size <= this.maxEntries) break;
			this.answers.delete(oldest);
		}

		try {
			return await entry.answer;
		} catch (error) {
			if (this.answers.get(key) === entry) this.answers.delete(key);
			throw error;
		}
	}
}

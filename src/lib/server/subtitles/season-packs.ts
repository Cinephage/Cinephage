/**
 * Season packs that were downloaded, kept for the other episodes.
 *
 * A provider lists the pack of a season for each of its episodes. Without this,
 * a search for a whole season downloads the same archive once per episode, and
 * again in every later run for the episodes that are not in it - each time a
 * download off the provider's quota.
 */

import { isZipContent } from './subtitle-content.js';

const HOUR_MS = 60 * 60 * 1000;

export interface SeasonPackCacheOptions {
	/** Total size of the archives that are kept. */
	maxBytes?: number;
	/** How long an archive is kept: enough for a run over the library. */
	contentTtlMs?: number;
	/** How long it is remembered that an archive lacks an episode. */
	lackingTtlMs?: number;
}

export class SeasonPackCache {
	private contents = new Map<string, { content: Buffer; at: number }>();
	private inFlight = new Map<string, Promise<Buffer>>();
	private lacking = new Map<string, number>();
	private readonly maxBytes: number;
	private readonly contentTtlMs: number;
	private readonly lackingTtlMs: number;

	constructor(options: SeasonPackCacheOptions = {}) {
		this.maxBytes = options.maxBytes ?? 32 * 1024 * 1024;
		this.contentTtlMs = options.contentTtlMs ?? HOUR_MS;
		this.lackingTtlMs = options.lackingTtlMs ?? 7 * 24 * HOUR_MS;
	}

	/**
	 * The content of a subtitle, downloaded once for the episodes that ask for the
	 * same archive. A failed download fails for all that wait for it, and is not
	 * remembered. Anything but an archive is handed over without being kept.
	 */
	async load(pack: string, download: () => Promise<Buffer>): Promise<Buffer> {
		const kept = this.contents.get(pack);
		if (kept && Date.now() - kept.at < this.contentTtlMs) return kept.content;

		const running = this.inFlight.get(pack);
		if (running) return running;

		const started = download();
		this.inFlight.set(pack, started);
		try {
			const content = await started;
			if (isZipContent(content)) this.keep(pack, content);
			return content;
		} finally {
			this.inFlight.delete(pack);
		}
	}

	/** Whether an earlier look into the archive did not find the episode. */
	lacks(pack: string, episode: string): boolean {
		const at = this.lacking.get(`${pack}|${episode}`);
		return at !== undefined && Date.now() - at < this.lackingTtlMs;
	}

	markLacking(pack: string, episode: string): void {
		const now = Date.now();
		for (const [key, at] of this.lacking) {
			if (now - at >= this.lackingTtlMs) this.lacking.delete(key);
		}
		this.lacking.set(`${pack}|${episode}`, now);
	}

	private keep(pack: string, content: Buffer): void {
		this.contents.delete(pack);
		this.contents.set(pack, { content, at: Date.now() });

		// Oldest first: a Map iterates in the order of insertion.
		let total = 0;
		for (const { content: kept } of this.contents.values()) total += kept.length;
		for (const [key, { content: kept, at }] of this.contents) {
			if (total <= this.maxBytes && Date.now() - at < this.contentTtlMs) break;
			this.contents.delete(key);
			total -= kept.length;
		}
	}
}

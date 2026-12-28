/**
 * One station picker for every generated queue.
 *
 * A daily mix, a radio and a user's own mix are the same deterministic pick
 * with different seeds: a genre bucket, an artist/album/track, or the user's
 * play history. The picker takes candidate cards plus ordered artist pools. It
 * opens with the lead artist's or lead track's first pick, then walks a
 * repeating pool pattern, taking one track per artist in shuffled round-robin
 * order with per-artist caps. The same inputs and random source always give
 * the same queue, so "today's mix" is stable across reloads without storing
 * anything.
 */
import type { MusicTrackCard } from './track-cards.js';

/** 32-bit string hash (FNV-1a), enough to turn a seed into a PRNG state. */
export function hashSeed(value: string): number {
	let hash = 0x811c9dc5;
	for (let i = 0; i < value.length; i += 1) {
		hash ^= value.charCodeAt(i);
		hash = Math.imul(hash, 0x01000193);
	}
	return hash >>> 0;
}

/** Small deterministic PRNG; the same seed string gives the same order all day. */
export function mulberry32(state: number): () => number {
	let a = state >>> 0;
	return () => {
		a = (a + 0x6d2b79f5) >>> 0;
		let t = a;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

export function shuffled<T>(items: T[], random: () => number): T[] {
	const next = items.slice();
	for (let i = next.length - 1; i > 0; i -= 1) {
		const j = Math.floor(random() * (i + 1));
		[next[i], next[j]] = [next[j], next[i]];
	}
	return next;
}

/** Stable card order before the seeded shuffle, independent of query order. */
export function cardOrder(a: MusicTrackCard, b: MusicTrackCard): number {
	return (
		a.artistId.localeCompare(b.artistId) ||
		a.albumId.localeCompare(b.albumId) ||
		(a.discNumber ?? 0) - (b.discNumber ?? 0) ||
		(a.trackNumber ?? 0) - (b.trackNumber ?? 0) ||
		a.id.localeCompare(b.id)
	);
}

export interface StationInput {
	cards: MusicTrackCard[];
	/** Ordered artist-id pools; the pattern decides which pool each step draws from. */
	pools: string[][];
	/** Artist that opens the station (radio seed); null for a plain mix. */
	leadArtistId?: string | null;
	/** Exact track that opens the station (track radio), when present. */
	leadTrackId?: string | null;
	leadCap?: number;
	artistCap?: number;
	/** Pool indices to cycle; default `[0]`. */
	pattern?: number[];
	limit: number;
	random: () => number;
}

/**
 * Pick up to `limit` cards from pooled artists. An artist belongs to the first
 * pool that names it; each artist's tracks are shuffled once and dealt out in
 * rounds, so one big discography cannot swallow the front of a station.
 */
export function pickStationCards(input: StationInput): MusicTrackCard[] {
	const { cards, pools, limit, random } = input;
	const cap = Math.max(0, Math.trunc(limit));
	if (cap === 0 || cards.length === 0) return [];

	const byArtist = new Map<string, MusicTrackCard[]>();
	for (const card of cards.slice().sort(cardOrder)) {
		const list = byArtist.get(card.artistId) ?? [];
		list.push(card);
		byArtist.set(card.artistId, list);
	}
	for (const [artistId, list] of byArtist) byArtist.set(artistId, shuffled(list, random));

	const poolArtists: string[][] = [];
	const placed = new Set<string>();
	for (const pool of pools) {
		const artists = shuffled(
			[...new Set(pool)].filter((id) => byArtist.has(id) && !placed.has(id)),
			random
		);
		for (const id of artists) placed.add(id);
		poolArtists.push(artists);
	}

	const leadCap = Math.max(1, Math.trunc(input.leadCap ?? input.artistCap ?? cap));
	const artistCap = Math.max(1, Math.trunc(input.artistCap ?? cap));
	const capFor = (artistId: string) => (artistId === input.leadArtistId ? leadCap : artistCap);
	const taken = new Map<string, number>();
	const used = new Set<string>();
	const picked: MusicTrackCard[] = [];

	const take = (artistId: string, wantedId?: string | null): MusicTrackCard | null => {
		const list = byArtist.get(artistId);
		if (!list || list.length === 0) return null;
		if ((taken.get(artistId) ?? 0) >= capFor(artistId)) return null;
		if (wantedId) {
			const index = list.findIndex((card) => card.id === wantedId);
			if (index >= 0) {
				const [card] = list.splice(index, 1);
				if (!used.has(card.id)) {
					used.add(card.id);
					taken.set(artistId, (taken.get(artistId) ?? 0) + 1);
					return card;
				}
			}
		}
		while (list.length > 0) {
			const card = list.shift() as MusicTrackCard;
			if (used.has(card.id)) continue;
			used.add(card.id);
			taken.set(artistId, (taken.get(artistId) ?? 0) + 1);
			return card;
		}
		return null;
	};

	// Lead: the exact seed track when asked for, otherwise the lead artist's first pick.
	if (input.leadTrackId) {
		const leadCard = cards.find((card) => card.id === input.leadTrackId);
		if (leadCard) {
			const first = take(leadCard.artistId, leadCard.id);
			if (first) picked.push(first);
		}
	}
	if (picked.length === 0 && input.leadArtistId) {
		const first = take(input.leadArtistId);
		if (first) picked.push(first);
	}

	const pattern = input.pattern && input.pattern.length > 0 ? input.pattern : [0];
	const cursors = poolArtists.map(() => 0);
	let step = 0;
	let idle = 0;
	while (picked.length < cap) {
		const poolIndex = pattern[step % pattern.length];
		step += 1;
		const artists = poolArtists[poolIndex] ?? [];
		let added: MusicTrackCard | null = null;
		if (artists.length > 0) {
			for (let tries = 0; tries < artists.length && !added; tries += 1) {
				const artistId = artists[cursors[poolIndex] % artists.length];
				cursors[poolIndex] += 1;
				added = take(artistId);
			}
		}
		if (added) {
			picked.push(added);
			idle = 0;
			continue;
		}
		idle += 1;
		// A whole pattern with nothing left means the pools are exhausted.
		if (idle >= pattern.length) break;
	}
	return picked;
}

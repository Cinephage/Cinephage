/**
 * Radio v1: a deterministic per-day mix seeded from an artist, album or track.
 *
 * No learned model and no event log (2026-12-25 discovery research). It blends
 * three pools that already exist on the server: the seed artist's own tracks,
 * library artists Deezer calls similar (the same cached lookup the artist page
 * uses), and library artists that share a genre with the seed. One seed per
 * day + seed keeps the station stable across plays without storing a queue.
 */
import { eq } from 'drizzle-orm';
import { db } from '#lib/server/db/index.js';
import { albums, artists, tracks } from '#lib/server/db/schema.js';
import { fetchDeezerArtistSupplement } from './detail.js';
import { listPlayableTrackCardsForArtists, type MusicTrackCard } from './track-cards.js';
import { createChildLogger } from '#lib/logging/index.js';

const logger = createChildLogger({ module: 'MusicRadio', logDomain: 'system' });

export type RadioSeedKind = 'artist' | 'album' | 'track';

export interface RadioSeed {
	kind: RadioSeedKind;
	id: string;
	name: string;
}

export interface RadioResult {
	seed: RadioSeed;
	entries: MusicTrackCard[];
}

export type RadioOutcome =
	{ status: 'ok'; radio: RadioResult } | { status: 'missing' } | { status: 'invalid-kind' };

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

function shuffled<T>(items: T[], random: () => number): T[] {
	const next = items.slice();
	for (let i = next.length - 1; i > 0; i -= 1) {
		const j = Math.floor(random() * (i + 1));
		[next[i], next[j]] = [next[j], next[i]];
	}
	return next;
}

export interface RadioPickInput {
	cards: MusicTrackCard[];
	seedArtistId: string;
	similarArtistIds: string[];
	genreArtistIds: string[];
	limit: number;
	random: () => number;
}

/**
 * Pick a radio queue from candidate cards. The seed artist's tracks open the
 * station and cap at four; every other artist caps at two so one similar band
 * cannot take over. Pool priority cycles similar, genre, seed.
 */
export function pickRadioCards(input: RadioPickInput): MusicTrackCard[] {
	const { cards, seedArtistId, similarArtistIds, genreArtistIds, limit, random } = input;
	const similar = new Set(similarArtistIds);
	const genre = new Set(genreArtistIds);
	const seedCap = 4;
	const artistCap = 2;
	const perArtist = new Map<string, number>();
	const picked: MusicTrackCard[] = [];
	const used = new Set<string>();

	const byArtist = new Map<string, MusicTrackCard[]>();
	for (const card of cards) {
		const list = byArtist.get(card.artistId) ?? [];
		list.push(card);
		byArtist.set(card.artistId, list);
	}
	const take = (artistId: string): MusicTrackCard | null => {
		const list = byArtist.get(artistId) ?? [];
		const cap = artistId === seedArtistId ? seedCap : artistCap;
		if ((perArtist.get(artistId) ?? 0) >= cap) return null;
		while (list.length > 0) {
			const card = list.shift()!;
			if (used.has(card.id)) continue;
			used.add(card.id);
			perArtist.set(artistId, (perArtist.get(artistId) ?? 0) + 1);
			return card;
		}
		return null;
	};
	const pools: string[][] = [[seedArtistId], [], []];
	for (const artistId of byArtist.keys()) {
		if (artistId === seedArtistId) continue;
		if (similar.has(artistId)) pools[1].push(artistId);
		else if (genre.has(artistId)) pools[2].push(artistId);
	}
	for (let i = 1; i < pools.length; i += 1) pools[i] = shuffled(pools[i], random);
	for (const list of byArtist.values()) {
		const copy = shuffled(list, random);
		list.length = 0;
		list.push(...copy);
	}

	const first = take(seedArtistId);
	if (first) picked.push(first);
	const cursor = [0, 0, 0];
	const cycle = [1, 1, 2, 2, 0];
	let cyclePos = 0;
	let guard = 0;
	while (picked.length < limit && guard < cards.length * 4 + 8) {
		guard += 1;
		const poolIndex = cycle[cyclePos % cycle.length];
		cyclePos += 1;
		const pool = pools[poolIndex];
		let added: MusicTrackCard | null = null;
		for (let tries = 0; tries < pool.length && !added; tries += 1) {
			const artistId = pool[cursor[poolIndex] % pool.length];
			cursor[poolIndex] += 1;
			added = take(artistId);
		}
		if (added) {
			picked.push(added);
			continue;
		}
		// Any pool empty of eligible tracks: fall back to whichever pool still has one.
		for (const index of [1, 2, 0]) {
			const fallbackPool = pools[index];
			for (let tries = 0; tries < fallbackPool.length && !added; tries += 1) {
				const artistId = fallbackPool[cursor[index] % fallbackPool.length];
				cursor[index] += 1;
				added = take(artistId);
			}
			if (added) break;
		}
		if (added) picked.push(added);
		else break;
	}
	return picked;
}

interface ResolvedSeed {
	seed: RadioSeed;
	artistId: string;
	artistName: string;
	genres: string[];
}

function resolveSeed(kind: string, id: string): ResolvedSeed | null {
	if (kind === 'artist') {
		const row = db
			.select({ id: artists.id, name: artists.name, genres: artists.genres })
			.from(artists)
			.where(eq(artists.id, id))
			.get();
		if (!row) return null;
		return {
			seed: { kind: 'artist', id: row.id, name: row.name },
			artistId: row.id,
			artistName: row.name,
			genres: row.genres ?? []
		};
	}
	if (kind === 'album') {
		const row = db
			.select({
				id: albums.id,
				title: albums.title,
				genres: albums.genres,
				artistId: artists.id,
				artistName: artists.name,
				artistGenres: artists.genres
			})
			.from(albums)
			.innerJoin(artists, eq(albums.artistId, artists.id))
			.where(eq(albums.id, id))
			.get();
		if (!row) return null;
		return {
			seed: { kind: 'album', id: row.id, name: row.title },
			artistId: row.artistId,
			artistName: row.artistName,
			genres: [...(row.genres ?? []), ...(row.artistGenres ?? [])]
		};
	}
	if (kind === 'track') {
		const row = db
			.select({
				id: tracks.id,
				title: tracks.title,
				artistId: artists.id,
				artistName: artists.name,
				genres: artists.genres
			})
			.from(tracks)
			.innerJoin(albums, eq(tracks.albumId, albums.id))
			.innerJoin(artists, eq(albums.artistId, artists.id))
			.where(eq(tracks.id, id))
			.get();
		if (!row) return null;
		return {
			seed: { kind: 'track', id: row.id, name: row.title },
			artistId: row.artistId,
			artistName: row.artistName,
			genres: row.genres ?? []
		};
	}
	return null;
}

function normalise(value: string): string {
	return value.trim().toLowerCase();
}

/** Radio for a seed artist/album/track; `dateKey` pins the daily order. */
export async function getRadio(
	kind: string,
	id: string,
	limit: number,
	dateKey = new Date().toISOString().slice(0, 10)
): Promise<RadioOutcome> {
	if (kind !== 'artist' && kind !== 'album' && kind !== 'track') {
		return { status: 'invalid-kind' };
	}
	const resolved = resolveSeed(kind, id);
	if (!resolved) return { status: 'missing' };

	const cap = Math.max(1, Math.min(Math.trunc(limit) || 30, 100));
	let similarNames: string[] = [];
	try {
		const supplement = await fetchDeezerArtistSupplement(resolved.artistName);
		similarNames = supplement.similarArtists.map((artist) => normalise(artist.name));
	} catch (error) {
		logger.debug(
			{ artistId: resolved.artistId, err: error instanceof Error ? error.message : String(error) },
			'[MusicRadio] Similar-artist lookup unavailable, using genres only'
		);
	}

	const allArtists = db
		.select({ id: artists.id, name: artists.name, genres: artists.genres })
		.from(artists)
		.all();
	const seedGenres = new Set(resolved.genres.map(normalise).filter(Boolean));
	const similarIds: string[] = [];
	const genreIds: string[] = [];
	for (const row of allArtists) {
		if (row.id === resolved.artistId) continue;
		if (similarNames.includes(normalise(row.name))) {
			similarIds.push(row.id);
			continue;
		}
		const rowGenres = (row.genres ?? []).map(normalise);
		if (seedGenres.size > 0 && rowGenres.some((genre) => seedGenres.has(genre))) {
			genreIds.push(row.id);
		}
	}

	const candidateArtists = [resolved.artistId, ...similarIds, ...genreIds];
	let cards = listPlayableTrackCardsForArtists(candidateArtists);
	// A brand-new library can still radio an artist with no genres: fall back to the seed's own tracks.
	if (cards.length === 0) cards = listPlayableTrackCardsForArtists([resolved.artistId]);

	const random = mulberry32(hashSeed(`${dateKey}:${kind}:${id}`));
	const entries = pickRadioCards({
		cards,
		seedArtistId: resolved.artistId,
		similarArtistIds: similarIds,
		genreArtistIds: genreIds,
		limit: cap,
		random
	});

	return { status: 'ok', radio: { seed: resolved.seed, entries } };
}

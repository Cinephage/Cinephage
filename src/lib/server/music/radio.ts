/**
 * Radio: a deterministic per-day station seeded from an artist, album or track.
 *
 * No learned model and no event log (2026-12-25 discovery research). It blends
 * three pools that already exist on the server: the seed artist's own tracks,
 * library artists similar to the seed (ListenBrainz Labs first, Deezer's
 * related lookup as the fallback), and library artists that share a genre with
 * the seed. One seed per day keeps the station stable across plays without
 * storing a queue; the player refills it by asking again with the tracks it
 * already queued excluded.
 */
import { eq } from 'drizzle-orm';
import { db } from '#lib/server/db/index.js';
import { albums, artists, tracks } from '#lib/server/db/schema.js';
import { fetchDeezerArtistSupplement } from './detail.js';
import { listPlayableTrackCardsForArtists, type MusicTrackCard } from './track-cards.js';
import { createChildLogger } from '#lib/logging/index.js';
import { hashSeed, mulberry32, pickStationCards } from './station.js';
import { similarArtists } from './similar-artists.js';
import { canonicalGenre } from './mixes.js';

export { hashSeed, mulberry32 } from './station.js';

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

export interface RadioPickInput {
	cards: MusicTrackCard[];
	seedArtistId: string;
	similarArtistIds: string[];
	genreArtistIds: string[];
	/** Exact track to open the station with (track radio); lead artist otherwise. */
	leadTrackId?: string | null;
	limit: number;
	random: () => number;
}

/**
 * Pick a radio queue from candidate cards. The seed artist's tracks open the
 * station and cap at four; every other artist caps at two so one similar band
 * cannot take over. Pool priority cycles similar, genre, seed.
 */
export function pickRadioCards(input: RadioPickInput): MusicTrackCard[] {
	return pickStationCards({
		cards: input.cards,
		pools: [[input.seedArtistId], input.similarArtistIds, input.genreArtistIds],
		leadArtistId: input.seedArtistId,
		leadTrackId: input.leadTrackId ?? null,
		leadCap: 4,
		artistCap: 2,
		pattern: [1, 1, 2, 2, 0],
		limit: input.limit,
		random: input.random
	});
}

export interface RadioOptions {
	/** Day bucket that pins the order; defaults to today (UTC date). */
	dateKey?: string;
	/** Tracks already queued or played: ask for the next batch of the station. */
	excludeTrackIds?: string[];
	/** Artists skipped out of this station session. */
	excludeArtistIds?: string[];
}

interface ResolvedSeed {
	seed: RadioSeed;
	artistId: string;
	artistName: string;
	artistMbid: string | null;
	genres: string[];
}

function resolveSeed(kind: string, id: string): ResolvedSeed | null {
	if (kind === 'artist') {
		const row = db
			.select({ id: artists.id, name: artists.name, mbid: artists.mbid, genres: artists.genres })
			.from(artists)
			.where(eq(artists.id, id))
			.get();
		if (!row) return null;
		return {
			seed: { kind: 'artist', id: row.id, name: row.name },
			artistId: row.id,
			artistName: row.name,
			artistMbid: row.mbid ?? null,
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
				artistMbid: artists.mbid,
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
			artistMbid: row.artistMbid ?? null,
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
				artistMbid: artists.mbid,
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
			artistMbid: row.artistMbid ?? null,
			genres: row.genres ?? []
		};
	}
	return null;
}

function normalise(value: string): string {
	return value.trim().toLowerCase();
}

function idSet(values: string[] | undefined, cap: number): Set<string> {
	return new Set(
		(values ?? [])
			.map((value) => value.trim())
			.filter(Boolean)
			.slice(0, cap)
	);
}

/**
 * Radio for a seed artist/album/track; the day bucket pins the order. The
 * player asks again with excluded tracks to continue the same station.
 */
export async function getRadio(
	kind: string,
	id: string,
	limit: number,
	options: RadioOptions = {}
): Promise<RadioOutcome> {
	if (kind !== 'artist' && kind !== 'album' && kind !== 'track') {
		return { status: 'invalid-kind' };
	}
	const resolved = resolveSeed(kind, id);
	if (!resolved) return { status: 'missing' };

	const dateKey = options.dateKey ?? new Date().toISOString().slice(0, 10);
	const excludedTracks = idSet(options.excludeTrackIds, 200);
	const excludedArtists = idSet(options.excludeArtistIds, 100);
	const cap = Math.max(1, Math.min(Math.trunc(limit) || 30, 100));

	const allArtists = db
		.select({ id: artists.id, name: artists.name, mbid: artists.mbid, genres: artists.genres })
		.from(artists)
		.all();
	const ownedByMbid = new Map<string, string>();
	for (const row of allArtists) {
		if (row.mbid) ownedByMbid.set(row.mbid, row.id);
	}

	// Primary: ListenBrainz Labs neighbours, cached per artist. Fallback: the
	// Deezer related-artist lookup the artist page already uses.
	let similarIds: string[] = [];
	if (resolved.artistMbid) {
		const similar = await similarArtists.artistsFor(resolved.artistMbid).catch(() => null);
		for (const entry of similar ?? []) {
			const ownedId = ownedByMbid.get(entry.mbid);
			if (
				ownedId &&
				ownedId !== resolved.artistId &&
				!excludedArtists.has(ownedId) &&
				!similarIds.includes(ownedId)
			) {
				similarIds.push(ownedId);
			}
		}
	}
	if (similarIds.length === 0) {
		try {
			const supplement = await fetchDeezerArtistSupplement(resolved.artistName);
			const names = new Set(supplement.similarArtists.map((artist) => normalise(artist.name)));
			similarIds = allArtists
				.filter(
					(row) =>
						row.id !== resolved.artistId &&
						names.has(normalise(row.name)) &&
						!excludedArtists.has(row.id)
				)
				.map((row) => row.id);
		} catch (error) {
			logger.debug(
				{
					artistId: resolved.artistId,
					err: error instanceof Error ? error.message : String(error)
				},
				'[MusicRadio] Similar-artist lookup unavailable, using genres only'
			);
		}
	}

	// Same top-level genre rule as the daily mixes: sharing one broad provider
	// tag ("pop", "r&b") is not a genre match; the canonical bucket is.
	const seedGenre = canonicalGenre(resolved.genres);
	const similarSet = new Set(similarIds);
	const genreIds =
		seedGenre === null
			? []
			: allArtists
					.filter(
						(row) =>
							row.id !== resolved.artistId &&
							!excludedArtists.has(row.id) &&
							!similarSet.has(row.id) &&
							canonicalGenre(row.genres) === seedGenre
					)
					.map((row) => row.id);

	const candidateArtists = [resolved.artistId, ...similarIds, ...genreIds].filter(
		(artistId) => !excludedArtists.has(artistId)
	);
	const visible = (card: MusicTrackCard) =>
		!excludedTracks.has(card.id) && !excludedArtists.has(card.artistId);
	let cards = listPlayableTrackCardsForArtists(candidateArtists).filter(visible);
	// A brand-new library can still radio an artist with no genres: fall back to the seed's own tracks.
	if (cards.length === 0) {
		cards = listPlayableTrackCardsForArtists([resolved.artistId]).filter(visible);
	}

	const random = mulberry32(hashSeed(`${dateKey}:${kind}:${id}`));
	const entries = pickRadioCards({
		cards,
		seedArtistId: resolved.artistId,
		similarArtistIds: similarIds,
		genreArtistIds: genreIds,
		leadTrackId: kind === 'track' ? id : null,
		limit: cap,
		random
	});

	return { status: 'ok', radio: { seed: resolved.seed, entries } };
}

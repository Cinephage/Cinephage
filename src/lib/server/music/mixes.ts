/**
 * Daily mixes, built on read from the playable library (no stored mix rows).
 *
 * Two kinds share one picker (`station.ts`): a genre mix groups the library by
 * one canonical genre per artist, and the signed-in user's mix uses their own
 * play state to seed familiar artists, same-genre neighbours and owned but
 * unplayed artists. Order is deterministic for the day, so the home is stable
 * across reloads and between requests; the player plays a mix through the
 * queue seed (`kind=mix`) and never stores it as a playlist unless the
 * listener saves one.
 */
import { eq, isNotNull, or } from 'drizzle-orm';
import { db } from '#lib/server/db/index.js';
import { albums, artists, mediaItems, musicPlayState, tracks } from '#lib/server/db/schema.js';
import { hashSeed, mulberry32, pickStationCards } from './station.js';
import { mapTrackCard, type MusicTrackCard } from './track-cards.js';

export interface MusicMixSummary {
	id: string;
	title: string;
	genre: string;
	subtitle: string;
	trackCount: number;
	coverUrls: string[];
}

export interface DailyMix extends MusicMixSummary {
	entries: MusicTrackCard[];
}

export interface MixSource {
	card: MusicTrackCard;
	genres: string[] | null;
}

export const MIX_TRACK_LIMIT = 40;
export const USER_MIX_ID = 'for-you';
const MIX_MIN_TRACKS = 3;
const MIX_MAX_COUNT = 5;
const USER_MIX_ID_PATTERN = [0, 1, 0, 2, 0, 1];
const USER_MIX_LEAD_CAP = 4;
const USER_MIX_ARTIST_CAP = 2;

/** Provider tags that map cleanly to one top-level genre. */
const TAG_GENRES: Record<string, string> = {
	// Electronic
	electronic: 'Electronic',
	electronica: 'Electronic',
	electro: 'Electronic',
	'electro house': 'Electronic',
	electroclash: 'Electronic',
	'electronic rock': 'Electronic',
	'french electro': 'Electronic',
	'french house': 'Electronic',
	house: 'Electronic',
	'jackin house': 'Electronic',
	'organic house': 'Electronic',
	techno: 'Electronic',
	'trance music': 'Electronic',
	edm: 'Electronic',
	club: 'Electronic',
	dance: 'Electronic',
	'dance-pop': 'Electronic',
	trance: 'Electronic',
	'synth-pop': 'Electronic',
	synthpop: 'Electronic',
	'nu disco': 'Electronic',
	disco: 'Electronic',
	idm: 'Electronic',
	dubstep: 'Electronic',
	ambient: 'Electronic',
	downtempo: 'Electronic',
	// Hip-Hop
	'hip hop': 'Hip-Hop',
	'hip-hop': 'Hip-Hop',
	rap: 'Hip-Hop',
	trap: 'Hip-Hop',
	drill: 'Hip-Hop',
	'boom bap': 'Hip-Hop',
	'east coast hip hop': 'Hip-Hop',
	'west coast hip hop': 'Hip-Hop',
	'gangsta rap': 'Hip-Hop',
	grime: 'Hip-Hop',
	// Soul & R&B
	soul: 'Soul & R&B',
	'r&b': 'Soul & R&B',
	'rhythm and blues': 'Soul & R&B',
	funk: 'Soul & R&B',
	gospel: 'Soul & R&B',
	'deep soul': 'Soul & R&B',
	'southern soul': 'Soul & R&B',
	'pop soul': 'Soul & R&B',
	'quiet storm': 'Soul & R&B',
	motown: 'Soul & R&B',
	// Chanson
	chanson: 'Chanson',
	'chanson française': 'Chanson',
	'chanson à texte': 'Chanson',
	cabaret: 'Chanson',
	europop: 'Chanson',
	schlager: 'Chanson',
	// Rock
	rock: 'Rock',
	'rock and roll': 'Rock',
	rockabilly: 'Rock',
	'classic rock': 'Rock',
	'hard rock': 'Rock',
	'pop rock': 'Rock',
	'psychedelic rock': 'Rock',
	'indie rock': 'Rock',
	'alternative rock': 'Rock',
	punk: 'Rock',
	'punk rock': 'Rock',
	metal: 'Rock',
	'heavy metal': 'Rock',
	grunge: 'Rock',
	// Pop
	pop: 'Pop',
	'traditional pop': 'Pop',
	// Jazz
	jazz: 'Jazz',
	'vocal jazz': 'Jazz',
	'jazz pop': 'Jazz',
	bebop: 'Jazz',
	swing: 'Jazz',
	'big band': 'Jazz',
	'cool jazz': 'Jazz',
	'smooth jazz': 'Jazz',
	// Everything else
	folk: 'Folk & Country',
	country: 'Folk & Country',
	bluegrass: 'Folk & Country',
	'singer-songwriter': 'Folk & Country',
	americana: 'Folk & Country',
	'folk rock': 'Folk & Country',
	classical: 'Classical',
	orchestra: 'Classical',
	opera: 'Classical',
	baroque: 'Classical',
	'chamber music': 'Classical',
	soundtrack: 'Soundtrack',
	latin: 'Latin',
	salsa: 'Latin',
	'bossa nova': 'Latin',
	reggaeton: 'Latin',
	tango: 'Latin',
	mpb: 'Latin',
	samba: 'Latin',
	reggae: 'Reggae',
	ska: 'Reggae',
	dancehall: 'Reggae',
	blues: 'Blues',
	'delta blues': 'Blues'
};

/** Fallback for provider tags not spelled out above, checked in order. */
const KEYWORD_GENRES: Array<[RegExp, string]> = [
	[/hip[- ]?hop|\brap\b|trap|drill|grime/, 'Hip-Hop'],
	[
		/house|techno|electro|\bedm\b|trance|synth|idm|dubstep|ambient|downtempo|disco|\bdance\b/,
		'Electronic'
	],
	[/soul|r&b|funk|gospel|motown/, 'Soul & R&B'],
	[/chanson|cabaret|schlager|europop/, 'Chanson'],
	[/rock|punk|metal|grunge/, 'Rock'],
	[/jazz|bebop|swing/, 'Jazz'],
	[/folk|country|bluegrass|singer-songwriter|americana/, 'Folk & Country'],
	[/classical|orchestra|opera|baroque/, 'Classical'],
	[/latin|salsa|bossa|reggaeton|tango|samba/, 'Latin'],
	[/reggae|ska|dancehall/, 'Reggae'],
	[/blues/, 'Blues'],
	[/pop/, 'Pop']
];

/**
 * One top-level genre for an artist: the first tag the provider gave that we
 * recognise, so the same artist never lands in two mixes.
 */
export function canonicalGenre(genres: string[] | null | undefined): string | null {
	for (const raw of genres ?? []) {
		const tag = raw.trim().toLowerCase();
		if (!tag) continue;
		const direct = TAG_GENRES[tag];
		if (direct) return direct;
		for (const [pattern, genre] of KEYWORD_GENRES) {
			if (pattern.test(tag)) return genre;
		}
	}
	return null;
}

/** A URL-safe, stable id for a genre label. */
export function mixIdForGenre(genre: string): string {
	return genre
		.normalize('NFD')
		.replace(/[\u0300-\u036f]/g, '')
		.toLowerCase()
		.replace(/\s*&\s*/g, '-')
		.replace(/[^a-z0-9]+/g, '-')
		.replace(/^-+|-+$/g, '');
}

export function currentMixDay(now = new Date()): string {
	return now.toISOString().slice(0, 10);
}

/**
 * Spread tracks across artists round-robin, so one artist with a big
 * discography cannot swallow the front of the mix.
 */
export function interleaveByArtist(
	cards: MusicTrackCard[],
	random: () => number,
	limit = MIX_TRACK_LIMIT
): MusicTrackCard[] {
	return pickStationCards({
		cards,
		pools: [[...new Set(cards.map((card) => card.artistId))]],
		pattern: [0],
		artistCap: limit,
		limit,
		random
	});
}

function decorateMix(
	id: string,
	title: string,
	genre: string,
	ordered: MusicTrackCard[]
): DailyMix {
	const artistCounts = new Map<string, { name: string; count: number }>();
	for (const card of ordered) {
		const entry = artistCounts.get(card.artistId) ?? { name: card.artistName, count: 0 };
		entry.count += 1;
		if (!entry.name) entry.name = card.artistName;
		artistCounts.set(card.artistId, entry);
	}
	const artists = [...artistCounts.values()]
		.sort((a, b) => b.count - a.count || a.name.localeCompare(b.name))
		.map((entry) => entry.name);
	const subtitle =
		artists.slice(0, 3).join(', ') + (artists.length > 3 ? ` +${artists.length - 3}` : '');
	const coverUrls = [
		...new Set(ordered.map((card) => card.coverUrl).filter((url): url is string => Boolean(url)))
	].slice(0, 4);
	return {
		id,
		title,
		genre,
		subtitle,
		trackCount: ordered.length,
		coverUrls,
		entries: ordered
	};
}

/**
 * Turn playable cards into the day's genre mixes. Pure, so the determinism and
 * the genre grouping are unit-testable without a database.
 */
export function planDailyMixes(sources: MixSource[], day: string): DailyMix[] {
	const groups = new Map<string, MusicTrackCard[]>();
	for (const source of sources) {
		const genre = canonicalGenre(source.genres);
		if (!genre) continue;
		const list = groups.get(genre) ?? [];
		list.push(source.card);
		groups.set(genre, list);
	}

	let entries = [...groups.entries()]
		.filter(([, cards]) => cards.length >= MIX_MIN_TRACKS)
		.sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]))
		.slice(0, MIX_MAX_COUNT);
	if (entries.length === 0) {
		const all = sources.map((source) => source.card);
		if (all.length >= MIX_MIN_TRACKS) entries = [['Library', all]];
	}

	return entries.map(([genre, cards]) => {
		const id = mixIdForGenre(genre);
		const random = mulberry32(hashSeed(`${day}|mix|${id}`));
		const ordered = interleaveByArtist(cards, random);
		return decorateMix(id, genre === 'Library' ? 'Library Mix' : `${genre} Mix`, genre, ordered);
	});
}

export interface UserPlay {
	trackId: string;
	playCount: number;
	lastPlayedAt: string;
}

/**
 * The signed-in user's own daily mix: familiar artists from their plays open
 * the list, then same-genre neighbours and owned-but-unplayed artists fill it
 * in. Pure, so the taste rules are testable without a database. A user with no
 * plays gets no personal mix (the genre mix stays their fallback).
 */
export function planUserMix(
	sources: MixSource[],
	plays: UserPlay[],
	day: string,
	userId: string
): DailyMix | null {
	const sourceByTrack = new Map(sources.map((source) => [source.card.id, source]));
	const artistPlays = new Map<
		string,
		{ name: string; genres: string[] | null; plays: number; lastPlayed: string }
	>();
	for (const play of plays) {
		if (!Number.isFinite(play.playCount) || play.playCount <= 0) continue;
		const source = sourceByTrack.get(play.trackId);
		if (!source) continue;
		const { card, genres } = source;
		const entry = artistPlays.get(card.artistId) ?? {
			name: card.artistName,
			genres,
			plays: 0,
			lastPlayed: ''
		};
		entry.plays += play.playCount;
		if (play.lastPlayedAt > entry.lastPlayed) entry.lastPlayed = play.lastPlayedAt;
		artistPlays.set(card.artistId, entry);
	}
	if (artistPlays.size === 0) return null;

	// The genre that carries most of what the user actually plays.
	const genreWeight = new Map<string, number>();
	for (const info of artistPlays.values()) {
		const genre = canonicalGenre(info.genres);
		if (!genre) continue;
		genreWeight.set(genre, (genreWeight.get(genre) ?? 0) + info.plays);
	}
	const topGenre =
		[...genreWeight.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]?.[0] ??
		null;

	const familiar = [...artistPlays.entries()]
		.sort(
			(a, b) =>
				b[1].plays - a[1].plays ||
				b[1].lastPlayed.localeCompare(a[1].lastPlayed) ||
				a[1].name.localeCompare(b[1].name)
		)
		.map(([artistId]) => artistId);
	const familiarSet = new Set(familiar);

	const known = new Map<string, string[] | null>();
	for (const source of sources) {
		if (!known.has(source.card.artistId)) known.set(source.card.artistId, source.genres);
	}
	const genreArtists =
		topGenre === null
			? []
			: [...known.entries()]
					.filter(
						([artistId, genres]) =>
							!familiarSet.has(artistId) && canonicalGenre(genres) === topGenre
					)
					.map(([artistId]) => artistId);
	const genreSet = new Set(genreArtists);
	const unplayed = [...known.keys()].filter(
		(artistId) => !familiarSet.has(artistId) && !genreSet.has(artistId)
	);

	const random = mulberry32(hashSeed(`${day}|user-mix|${userId}`));
	const ordered = pickStationCards({
		cards: sources.map((source) => source.card),
		pools: [familiar, genreArtists, unplayed],
		leadArtistId: familiar[0] ?? null,
		leadCap: USER_MIX_LEAD_CAP,
		artistCap: USER_MIX_ARTIST_CAP,
		pattern: USER_MIX_ID_PATTERN,
		limit: MIX_TRACK_LIMIT,
		random
	});
	if (ordered.length < MIX_MIN_TRACKS) return null;
	return decorateMix(USER_MIX_ID, 'Your Mix', topGenre ?? 'For you', ordered);
}

function loadSources(): MixSource[] {
	return db
		.select({
			id: tracks.id,
			title: tracks.title,
			artistId: artists.id,
			artistName: artists.name,
			artistGenres: artists.genres,
			albumId: albums.id,
			albumTitle: albums.title,
			year: albums.year,
			duration: tracks.duration,
			discNumber: tracks.discNumber,
			trackNumber: tracks.trackNumber,
			position: tracks.position,
			hasFile: tracks.hasFile,
			streamSource: albums.streamSource,
			coverPath: albums.coverPath,
			releaseMbid: albums.releaseMbid,
			providerRefs: mediaItems.providerRefs
		})
		.from(tracks)
		.innerJoin(albums, eq(tracks.albumId, albums.id))
		.innerJoin(artists, eq(albums.artistId, artists.id))
		.innerJoin(mediaItems, eq(mediaItems.id, albums.mediaItemId))
		.where(or(eq(tracks.hasFile, true), isNotNull(albums.streamSource)))
		.all()
		.map((row) => ({ card: mapTrackCard(row), genres: row.artistGenres ?? null }));
}

export function buildDailyMixes(day = currentMixDay()): DailyMix[] {
	return planDailyMixes(loadSources(), day);
}

export function buildUserMix(userId: string, day = currentMixDay()): DailyMix | null {
	const plays = db
		.select({
			trackId: musicPlayState.trackId,
			playCount: musicPlayState.playCount,
			lastPlayedAt: musicPlayState.lastPlayedAt
		})
		.from(musicPlayState)
		.where(eq(musicPlayState.userId, userId))
		.all();
	if (plays.length === 0) return null;
	return planUserMix(loadSources(), plays, day, userId);
}

export function getDailyMix(id: string, day = currentMixDay(), userId?: string): DailyMix | null {
	if (id === USER_MIX_ID) return userId ? buildUserMix(userId, day) : null;
	return buildDailyMixes(day).find((mix) => mix.id === id) ?? null;
}

export function summarizeMixes(mixes: DailyMix[]): MusicMixSummary[] {
	return mixes.map((mix) => ({
		id: mix.id,
		title: mix.title,
		genre: mix.genre,
		subtitle: mix.subtitle,
		trackCount: mix.trackCount,
		coverUrls: mix.coverUrls
	}));
}

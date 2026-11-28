/**
 * The mix planner: which tracks belong in "Daily Mix 3", and why.
 *
 * Pure and deterministic on purpose. Everything a mix is made of - how much of it
 * is music you already play, how much is a deep cut, how much is exploration, how
 * many mixes, how long - is an argument, so the policy can be tested without a
 * database and a listener can be handed six mixes that stay the same all day and
 * change tomorrow.
 *
 * The signals are the ones this app actually has: a media server's play count and
 * last-played date per track, the album and artist a track was filed under, and
 * album genres where MusicBrainz supplied them. There is no crowd here, so there
 * is no collaborative filtering to fake: taste is what one person played, recency
 * weighted, and novelty is what they own but have not played.
 */

/** One playable track, as the planner sees it. */
export interface MixCandidate {
	trackId: string;
	title: string;
	artistId: string;
	artistName: string;
	albumId: string;
	albumTitle: string;
	year: number | null;
	/** First album genre, when the release group carried any. */
	genre: string | null;
	/** The media server's item id - without it the track cannot be delivered. */
	serverItemId: string;
	playCount: number;
	lastPlayedAt: string | null;
}

export interface MixOptions {
	/** How many daily mixes to build. */
	mixCount: number;
	/** Target length of one mix. */
	tracksPerMix: number;
	/** Share of a mix drawn from tracks the listener plays. */
	familiarShare: number;
	/** Share drawn from the core artist's unplayed tracks. */
	novelShare: number;
	/** Share drawn from artists outside the mix's cluster. */
	exploreShare: number;
	/** Cap so one prolific artist cannot fill a whole mix. */
	maxTracksPerArtist: number;
}

export const DEFAULT_MIX_OPTIONS: MixOptions = {
	mixCount: 6,
	tracksPerMix: 40,
	familiarShare: 0.55,
	novelShare: 0.25,
	exploreShare: 0.2,
	maxTracksPerArtist: 12
};

export type MixBucket = 'familiar' | 'novel' | 'explore';

export interface PlannedTrack {
	trackId: string;
	bucket: MixBucket;
	/** The artist the row is explained by (the core artist, or the explored one). */
	reasonArtist: string;
	/** The genre that made an explored track adjacent, when one did. */
	reasonGenre: string | null;
}

export interface MixPlan {
	index: number;
	name: string;
	subtitle: string;
	seedArtistId: string | null;
	seedArtistName: string | null;
	tracks: PlannedTrack[];
}

/**
 * How long a play keeps counting. A track played heavily two months ago is a
 * weaker signal than one played twice last week, and a fixed half-life is the
 * cheapest honest version of that.
 */
const RECENCY_HALF_LIFE_DAYS = 45;

/** Tracks played inside this window are not re-served in the same mix. */
const FRESHNESS_DAYS = 2;

/** How many years apart two albums may sit and still count as one era. */
const ERA_WINDOW_YEARS = 7;

export function playWeight(candidate: MixCandidate, now: Date): number {
	if (candidate.playCount <= 0) return 0;
	const base = Math.log1p(candidate.playCount);
	if (!candidate.lastPlayedAt) return base * 0.5;
	const playedAt = Date.parse(candidate.lastPlayedAt);
	if (Number.isNaN(playedAt)) return base * 0.5;
	const ageDays = Math.max(0, (now.getTime() - playedAt) / 86_400_000);
	return base * Math.pow(0.5, ageDays / RECENCY_HALF_LIFE_DAYS);
}

function daysSincePlayed(candidate: MixCandidate, now: Date): number {
	if (!candidate.lastPlayedAt) return Number.POSITIVE_INFINITY;
	const playedAt = Date.parse(candidate.lastPlayedAt);
	if (Number.isNaN(playedAt)) return Number.POSITIVE_INFINITY;
	return Math.max(0, (now.getTime() - playedAt) / 86_400_000);
}

/** Deterministic RNG so a mix is stable for a day and different the next. */
function mulberry32(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let t = state;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

/** FNV-1a over a string, so a date and an index become a seed. */
export function seedFrom(text: string): number {
	let hash = 0x811c9dc5;
	for (let i = 0; i < text.length; i++) {
		hash ^= text.charCodeAt(i);
		hash = Math.imul(hash, 0x01000193);
	}
	return hash >>> 0;
}

interface ArtistProfile {
	artistId: string;
	artistName: string;
	score: number;
	genres: Set<string>;
	years: number[];
	tracks: MixCandidate[];
}

function profileArtists(candidates: MixCandidate[], now: Date): ArtistProfile[] {
	const byArtist = new Map<string, ArtistProfile>();

	for (const candidate of candidates) {
		let profile = byArtist.get(candidate.artistId);
		if (!profile) {
			profile = {
				artistId: candidate.artistId,
				artistName: candidate.artistName,
				score: 0,
				genres: new Set(),
				years: [],
				tracks: []
			};
			byArtist.set(candidate.artistId, profile);
		}
		profile.tracks.push(candidate);
		profile.score += playWeight(candidate, now);
		if (candidate.genre) profile.genres.add(candidate.genre.toLowerCase());
		if (candidate.year) profile.years.push(candidate.year);
	}

	for (const profile of byArtist.values()) {
		// A small depth prior: an artist with a shelf of albums but no plays is a
		// better mix seed than one with a single track, and a cold library still
		// produces mixes instead of six empty lists.
		profile.score += Math.min(0.5, profile.tracks.length * 0.02);
		profile.tracks.sort((a, b) => playWeight(b, now) - playWeight(a, now));
	}

	return [...byArtist.values()].sort((a, b) => b.score - a.score);
}

function sharedGenres(a: ArtistProfile, b: ArtistProfile): number {
	let shared = 0;
	for (const genre of a.genres) if (b.genres.has(genre)) shared++;
	return shared;
}

function medianYear(profile: ArtistProfile): number | null {
	if (profile.years.length === 0) return null;
	const sorted = [...profile.years].sort((a, b) => a - b);
	return sorted[Math.floor(sorted.length / 2)];
}

/**
 * Artists that belong beside the core artist: shared genre first (when the
 * catalog gave us any), same era second. There is no cross-artist play
 * co-occurrence yet, so this is the honest neighbourhood - and the UI says which
 * one it used.
 */
function neighboursOf(core: ArtistProfile, profiles: ArtistProfile[]): ArtistProfile[] {
	const coreYear = medianYear(core);
	return profiles
		.filter((profile) => profile.artistId !== core.artistId)
		.map((profile) => {
			const genres = sharedGenres(core, profile);
			const year = medianYear(profile);
			const era = coreYear != null && year != null ? Math.abs(coreYear - year) : Infinity;
			return { profile, genres, era };
		})
		.filter((entry) => entry.genres > 0 || entry.era <= ERA_WINDOW_YEARS)
		.sort((a, b) => b.genres - a.genres || a.era - b.era || b.profile.score - a.profile.score)
		.map((entry) => entry.profile);
}

/** Pick `count` tracks without replacement, weighted; falls back to the head. */
function weightedPick(
	pool: MixCandidate[],
	count: number,
	weight: (candidate: MixCandidate) => number,
	rng: () => number
): MixCandidate[] {
	const remaining = [...pool];
	const picked: MixCandidate[] = [];

	while (picked.length < count && remaining.length > 0) {
		const weights = remaining.map((candidate) => Math.max(0.0001, weight(candidate)));
		const total = weights.reduce((sum, value) => sum + value, 0);
		let target = rng() * total;
		let index = remaining.length - 1;
		for (let i = 0; i < remaining.length; i++) {
			target -= weights[i];
			if (target <= 0) {
				index = i;
				break;
			}
		}
		picked.push(remaining[index]);
		remaining.splice(index, 1);
	}

	return picked;
}

function sharesToCounts(options: MixOptions): { familiar: number; novel: number; explore: number } {
	const total = options.tracksPerMix;
	const raw = [options.familiarShare, options.novelShare, options.exploreShare];
	const sum = raw.reduce((acc, value) => acc + value, 0) || 1;
	const familiar = Math.round((total * options.familiarShare) / sum);
	const novel = Math.round((total * options.novelShare) / sum);
	const explore = Math.max(0, total - familiar - novel);
	return { familiar, novel, explore };
}

/**
 * Interleave the buckets so the mix does not play in three blocks, and never put
 * two tracks from one album back to back - a mix that does reads as an album
 * someone forgot to shuffle.
 */
function orderMix(selected: PlannedTrack[], byId: Map<string, MixCandidate>): PlannedTrack[] {
	const queues: Record<MixBucket, PlannedTrack[]> = {
		familiar: [],
		novel: [],
		explore: []
	};
	for (const track of selected) queues[track.bucket].push(track);

	const ordered: PlannedTrack[] = [];
	const pattern: MixBucket[] = ['familiar', 'familiar', 'novel', 'familiar', 'explore', 'novel'];
	const buckets: MixBucket[] = ['familiar', 'novel', 'explore'];
	let cursor = 0;

	while (ordered.length < selected.length) {
		const last = ordered[ordered.length - 1];
		const lastAlbumId = last ? (byId.get(last.trackId)?.albumId ?? null) : null;

		let take: { bucket: MixBucket; index: number } | null = null;
		for (let offset = 0; offset < pattern.length; offset++) {
			const bucket = pattern[(cursor + offset) % pattern.length];
			const queue = queues[bucket];
			if (queue.length === 0) continue;
			const index = queue.findIndex((candidate) => {
				const albumId = byId.get(candidate.trackId)?.albumId;
				return !(lastAlbumId && albumId && albumId === lastAlbumId);
			});
			if (index === -1) continue;
			take = { bucket, index };
			cursor = (cursor + offset + 1) % pattern.length;
			break;
		}

		if (!take) {
			// Everything left is from the album that just played. Take the head of
			// the longest queue: a repeated album beats a mix that stops early.
			const bucket = buckets
				.filter((entry) => queues[entry].length > 0)
				.sort((a, b) => queues[b].length - queues[a].length)[0];
			take = { bucket, index: 0 };
		}

		ordered.push(queues[take.bucket].splice(take.index, 1)[0]);
	}

	return ordered;
}

/**
 * Build a radio from a seed track, album or artist.
 *
 * The difference from a daily mix is the starting point, not the machinery: a
 * daily mix is chosen for you by your plays, a radio is chosen by you and then
 * walks outward - the seed, its album, the rest of the artist, then the artists
 * that sit beside them. Everything is already in the library, so this is a
 * sequence, not a queue of lookups.
 *
 * Returns null when the seed names nothing playable, which the caller reports
 * rather than serving an empty list.
 */
export function planRadio(
	candidates: MixCandidate[],
	seed: { trackId?: string | null; albumId?: string | null; artistId?: string | null },
	options: MixOptions,
	seedText: string,
	now: Date
): MixPlan | null {
	const playable = candidates.filter((candidate) => candidate.serverItemId);
	if (playable.length === 0) return null;

	const seedTrack = seed.trackId
		? (playable.find((candidate) => candidate.trackId === seed.trackId) ?? null)
		: null;
	const seedAlbumId = seed.albumId ?? seedTrack?.albumId ?? null;
	const seedArtistId = seed.artistId ?? seedTrack?.artistId ?? null;

	const core = seedArtistId
		? playable.filter((candidate) => candidate.artistId === seedArtistId)
		: [];
	if (core.length === 0 && !seedAlbumId) return null;

	const artistName = seedTrack?.artistName ?? core[0]?.artistName ?? null;
	if (!artistName) return null;

	const byId = new Map(playable.map((candidate) => [candidate.trackId, candidate]));
	const rng = mulberry32(seedFrom(seedText));
	const picked: PlannedTrack[] = [];
	const used = new Set<string>();
	const target = Math.max(1, Math.min(options.tracksPerMix, playable.length));

	const take = (
		candidate: MixCandidate,
		bucket: MixBucket,
		reasonArtist: string,
		genre: string | null
	) => {
		if (picked.length >= target || used.has(candidate.trackId)) return;
		used.add(candidate.trackId);
		picked.push({ trackId: candidate.trackId, bucket, reasonArtist, reasonGenre: genre });
	};

	// 1. The seed itself, then the album it came from - the radio must start where
	// the listener pointed, or it reads as a different station.
	if (seedTrack) take(seedTrack, 'familiar', artistName, null);
	if (seedAlbumId) {
		for (const candidate of playable.filter((entry) => entry.albumId === seedAlbumId)) {
			take(candidate, 'familiar', candidate.artistName, null);
		}
	}

	// 2. The artist: what they play first, then the deep cuts.
	const played = core
		.filter((candidate) => candidate.playCount > 0 && !used.has(candidate.trackId))
		.sort((a, b) => playWeight(b, now) - playWeight(a, now));
	for (const candidate of played) take(candidate, 'familiar', artistName, null);
	for (const candidate of weightedPick(
		core.filter((candidate) => candidate.playCount === 0 && !used.has(candidate.trackId)),
		target,
		() => 1,
		rng
	)) {
		take(candidate, 'novel', artistName, null);
	}

	// 3. Outward: the artists beside this one, then anything left in the library,
	// so a small library still fills the list instead of stopping at one artist.
	const coreProfile = profileArtists(core, now)[0];
	const profiles = profileArtists(playable, now);
	const neighbours = coreProfile ? neighboursOf(coreProfile, profiles) : [];
	for (const neighbour of neighbours) {
		const genre =
			coreProfile != null
				? ([...coreProfile.genres].find((entry) => neighbour.genres.has(entry)) ?? null)
				: null;
		for (const candidate of weightedPick(
			neighbour.tracks.filter((entry) => !used.has(entry.trackId)),
			target,
			(entry) => (entry.playCount > 0 ? 2 : 1),
			rng
		)) {
			take(candidate, 'explore', candidate.artistName, genre);
		}
	}
	for (const candidate of weightedPick(
		playable.filter((entry) => !used.has(entry.trackId)),
		target,
		(entry) => (entry.playCount > 0 ? 2 : 1),
		rng
	)) {
		take(candidate, 'explore', candidate.artistName, null);
	}

	if (picked.length === 0) return null;

	const ordered = orderMix(picked, byId);
	// Keep the seed at the top: orderMix is built for a mix, not a station.
	if (seedTrack) {
		const index = ordered.findIndex((entry) => entry.trackId === seedTrack.trackId);
		if (index > 0) ordered.unshift(...ordered.splice(index, 1));
	}

	return {
		index: 0,
		name: `Radio · ${artistName}`,
		subtitle: artistName,
		seedArtistId: seedArtistId ?? null,
		seedArtistName: artistName,
		tracks: ordered
	};
}

/**
 * Build one daily mix per top artist.
 *
 * A track appears in at most one mix: six mixes that all open with the same song
 * are one mix printed six times. Anything the listener played in the last
 * `FRESHNESS_DAYS` is held back from the familiar pool so yesterday's mix does not
 * come back untouched.
 */
export function planDailyMixes(
	candidates: MixCandidate[],
	options: MixOptions,
	seedText: string,
	now: Date
): MixPlan[] {
	const playable = candidates.filter((candidate) => candidate.serverItemId);
	if (playable.length === 0) return [];

	const profiles = profileArtists(playable, now);
	const byId = new Map(playable.map((candidate) => [candidate.trackId, candidate]));
	const used = new Set<string>();
	const plans: MixPlan[] = [];

	const cores = profiles.slice(0, Math.max(1, Math.min(options.mixCount, profiles.length)));

	// A library smaller than mixCount × tracksPerMix must not hand the first mixes
	// everything and the last ones nothing. Each mix gets its fair share of what
	// can actually be played, and a repeat is never the answer: a short mix of
	// tracks you have not heard beats a long one that plays the same song twice.
	const fairShare = Math.max(1, Math.floor(playable.length / cores.length));
	const mixLength = Math.min(options.tracksPerMix, fairShare);
	const counts = sharesToCounts({ ...options, tracksPerMix: mixLength });

	for (let index = 0; index < cores.length; index++) {
		const core = cores[index];
		const rng = mulberry32(seedFrom(`${seedText}|${index}`));
		const picked: PlannedTrack[] = [];
		const takenByArtist = new Map<string, number>();

		const take = (
			candidate: MixCandidate,
			bucket: MixBucket,
			reasonArtist: string,
			reasonGenre: string | null
		) => {
			if (used.has(candidate.trackId)) return;
			const taken = takenByArtist.get(candidate.artistId) ?? 0;
			if (taken >= options.maxTracksPerArtist) return;
			used.add(candidate.trackId);
			takenByArtist.set(candidate.artistId, taken + 1);
			picked.push({ trackId: candidate.trackId, bucket, reasonArtist, reasonGenre });
		};

		const fresh = (candidate: MixCandidate) => daysSincePlayed(candidate, now) >= FRESHNESS_DAYS;
		const familiarPool = core.tracks.filter(
			(candidate) => candidate.playCount > 0 && fresh(candidate) && !used.has(candidate.trackId)
		);
		const novelPool = core.tracks.filter(
			(candidate) => candidate.playCount === 0 && !used.has(candidate.trackId)
		);

		for (const candidate of weightedPick(
			familiarPool,
			counts.familiar,
			(entry) => playWeight(entry, now),
			rng
		)) {
			take(candidate, 'familiar', core.artistName, null);
		}
		for (const candidate of weightedPick(novelPool, counts.novel, () => 1, rng)) {
			take(candidate, 'novel', core.artistName, null);
		}

		const neighbours = neighboursOf(core, profiles);
		const coreIds = new Set(cores.map((profile) => profile.artistId));

		// Explore from outside the day's core artists first: a mix that spends its
		// exploration on another mix's headline act leaves that mix with nothing
		// fresh. In a library with only core artists there is no outside, so fall
		// back to the neighbours themselves.
		const collectExplore = (exclude: Set<string>) => {
			const pool: Array<{ candidate: MixCandidate; genre: string | null }> = [];
			for (const neighbour of neighbours) {
				if (exclude.has(neighbour.artistId)) continue;
				const genre = [...core.genres].find((entry) => neighbour.genres.has(entry)) ?? null;
				for (const candidate of neighbour.tracks) {
					if (used.has(candidate.trackId)) continue;
					// Exploration is for music they have not worn out; a track they play
					// constantly is not exploration, it is a familiar from another artist.
					if (candidate.playCount > 0 && !fresh(candidate)) continue;
					pool.push({ candidate, genre });
				}
			}
			return pool;
		};

		let explorePool = collectExplore(coreIds);
		if (explorePool.length === 0) explorePool = collectExplore(new Set());

		const explored = weightedPick(
			explorePool.map((entry) => entry.candidate),
			counts.explore,
			() => 1,
			rng
		);
		for (const candidate of explored) {
			const entry = explorePool.find((item) => item.candidate.trackId === candidate.trackId);
			take(candidate, 'explore', candidate.artistName, entry?.genre ?? null);
		}

		// Top up short mixes: a small library should still hand back a full list,
		// and the bucket label stays truthful about where the track came from.
		if (picked.length < mixLength) {
			const leftoverPool = (excludeCores: boolean) =>
				playable.filter(
					(candidate) =>
						!used.has(candidate.trackId) &&
						(!excludeCores || !coreIds.has(candidate.artistId)) &&
						(candidate.playCount > 0 ? fresh(candidate) : candidate.artistId !== core.artistId)
				);
			// Same rule as exploration: do not spend another core artist's tracks
			// topping up this mix, or the next mix opens empty.
			let leftovers = leftoverPool(true);
			if (leftovers.length === 0) leftovers = leftoverPool(false);
			const topUp = weightedPick(
				leftovers,
				Math.min(mixLength - picked.length, counts.explore),
				(candidate) => (candidate.playCount > 0 ? 2 : 1),
				rng
			);
			for (const candidate of topUp) {
				const bucket: MixBucket = candidate.artistId === core.artistId ? 'novel' : 'explore';
				take(candidate, bucket, candidate.artistName, null);
			}
		}

		if (picked.length === 0) continue;

		plans.push({
			index: index + 1,
			name: `Daily Mix ${index + 1}`,
			subtitle: core.artistName,
			seedArtistId: core.artistId,
			seedArtistName: core.artistName,
			tracks: orderMix(picked, byId)
		});
	}

	return plans;
}

import { eq } from 'drizzle-orm';
import { db } from '#lib/server/db/index.js';
import { albums, artists, tracks } from '#lib/server/db/schema.js';
import { getIndexerManager } from '#lib/server/indexers/IndexerManager.js';
import {
	getCategoriesForSearchType,
	type MusicSearchCriteria,
	type RejectedIndexer,
	type SearchResult
} from '#lib/server/indexers/types/index.js';
import { createChildLogger } from '#lib/logging/index.js';
import { NotFoundError } from '#lib/errors/index.js';
import { isShownLink } from '#lib/server/utils/urlSecurity.js';
import {
	calculateTitleSimilarity,
	normalizeTitleForMatch
} from '#lib/server/library/title-matching.js';
import { anotherArtistInFront, type WantedMusic } from './another-artist.js';
import { compareSpellings, plainSpelling } from './name-spellings.js';
import { gradeMusicRelease, type MusicQualityProfile } from './parse-release.js';
import { musicProfileService } from './MusicProfileService.js';
import { soulseekSearchService } from './soulseek/SoulseekSearch.js';
import { inSharedScripts, isTelling } from '#lib/utils/shared-scripts.js';
import { parseMusicStreamUrl } from './stream-url.js';
import { blocklistService } from '#lib/server/blocklist/BlocklistService.js';
import { getDownloadClientManager } from '#lib/server/downloadClients/DownloadClientManager.js';

const logger = createChildLogger({ module: 'MusicSearchService', logDomain: 'system' });

const INTERACTIVE_SEARCH_TIMEOUT_MS = 45_000;

/** One candidate release for an album, as the interactive search shows it. */
export interface MusicReleaseCandidate {
	title: string;
	guid: string | null;
	indexerId: string | null;
	indexerName: string | null;
	protocol: string | null;
	size: number | null;
	seeders: number | null;
	leechers: number | null;
	categories: number[];
	downloadUrl: string | null;
	magnetUrl: string | null;
	infoHash: string | null;
	/** What the tracker asks for this torrent, when it says so: a ratio, and minutes of seeding. */
	minimumRatio?: number;
	minimumSeedTime?: number;
	publishDate: Date;
	/** True when the release is filed under an audio category (3000-3999). */
	isAudioCategory: boolean;
	/** 0-1 similarity between the release title and the album being searched for. */
	relevance?: number;
	/** Parsed format (flac/mp3/…) so the UI can say what the release actually is. */
	format?: string;
	bitDepth?: number | null;
	/** Stated kbps, when the name gives one (often without a codec). */
	bitrateKbps?: number | null;
	sampleRateKhz?: number | null;
	/** Profile score, 0-1000, same scale as video profiles. */
	score?: number;
	/** False when the quality profile rejects it (no tier matches, size bounds…). */
	accepted?: boolean;
	/** Ladder rung, 0 = best; -1 when nothing matched. */
	tierIndex?: number;
	tierLabel?: string | null;
	/** Why it was rejected, when it was. */
	reasons?: string[];
	/** The act in the artist's place of the name, when it is clearly another one. */
	anotherArtist?: string | null;
	/**
	 * The last folder and the name of the file behind a row of one Soulseek file.
	 * The title of such a row names the song that was searched for, whatever the
	 * file is.
	 */
	peerFile?: string;
}

/** Without a client there is nothing to search with, and no row to report. */
async function useSoulseek(requested: boolean | undefined): Promise<boolean> {
	if (!requested) return false;
	return Boolean(await getDownloadClientManager().getClientForProtocol('soulseek'));
}

/** Audio categories are the only ones worth offering for an album. */
export function isAudioCategory(category: number): boolean {
	return category >= 3000 && category < 4000;
}

/** One indexer's (or Soulseek's) contribution - the same shape the movie/TV
 *  interactive search reports per indexer, so SearchStats can show both. */
export interface MusicSearchIndexerResult {
	name: string;
	count: number;
	durationMs: number;
	error?: string;
}

/**
 * Search metadata for the interactive-search UI: result/rejection counts,
 * timing, and a per-indexer (+ Soulseek) breakdown. Music search runs its own
 * grading (`gradeMusicRelease`) instead of the quality-filter enrichment
 * pipeline, so there is no dedup/filter-step breakdown to report - only what
 * this pipeline actually has.
 */
export interface MusicSearchMeta {
	totalResults: number;
	rejectedCount: number;
	searchTimeMs: number;
	indexerCount: number;
	indexerResults: Record<string, MusicSearchIndexerResult>;
	rejectedIndexers?: RejectedIndexer[];
	/** Pipeline stages: deduplicated, matching the title, then actually offered. */
	afterDedup: number;
	afterFiltering: number;
	afterEnrichment: number;
}

/** Builds the reportable search meta from an indexer-manager result, the
 *  candidates actually shown (post relevance/blocklist filtering), and an
 *  optional Soulseek pass run alongside it. */
function buildSearchMeta(
	result: SearchResult,
	matchingCount: number,
	shown: MusicReleaseCandidate[],
	soulseek: { count: number; durationMs: number; error?: string } | null
): MusicSearchMeta {
	const indexerResults: Record<string, MusicSearchIndexerResult> = {};
	for (const ir of result.indexerResults) {
		indexerResults[ir.indexerId] = {
			name: ir.indexerName,
			count: ir.results.length,
			durationMs: ir.searchTimeMs,
			error: ir.error
		};
	}
	if (soulseek) {
		indexerResults['soulseek'] = {
			name: 'Soulseek (slskd)',
			count: soulseek.count,
			durationMs: soulseek.durationMs,
			error: soulseek.error
		};
	}
	const soulseekCount = soulseek?.count ?? 0;
	const raw = result.indexerResults.reduce((sum, ir) => sum + ir.results.length, soulseekCount);
	const deduplicated = (result.releases?.length ?? 0) + soulseekCount;
	return {
		totalResults: raw,
		afterDedup: deduplicated,
		afterFiltering: matchingCount,
		afterEnrichment: shown.length,
		rejectedCount: shown.filter((candidate) => candidate.accepted === false).length,
		searchTimeMs: Math.max(result.searchTimeMs, soulseek?.durationMs ?? 0),
		indexerCount: Object.keys(indexerResults).length,
		indexerResults,
		rejectedIndexers: result.rejectedIndexers
	};
}

/**
 * The text sent to indexers. They match words literally and release names drop
 * punctuation, so "Album: Subtitle" or a curly apostrophe finds nothing.
 */
export function musicSearchQuery(...parts: string[]): string {
	const raw = parts.join(' ');
	const cleaned = raw
		.replace(/['\u2018\u2019`]/g, '')
		.replace(/[:;,"\u201c\u201d()[\]{}/\\|\u2013\u2014\u2026-]+/g, ' ')
		// Only at the end of a word, so a name like P!nk keeps its spelling.
		.replace(/[!?.]+(?=\s|$)/g, '')
		.replace(/\s+/g, ' ')
		.trim();
	// A name made only of punctuation is still a name.
	return cleaned || raw;
}

/**
 * When the indexers are asked a second time, with the accented letters of the
 * query written plain: when they found nothing at all, or when the release a
 * person picked is not among what they returned. The built-in library indexer
 * offers a stream of any album, which says nothing about the others.
 */
export type AskPlain = 'if-nothing-found' | { unlessListed: string };

/**
 * Ask the indexers. One that matches words letter by letter returns a release
 * written without accents only when asked that way. A search by hand and the
 * grab of a listed release say when that is worth it; without `askPlain` the
 * name is asked as written only.
 */
async function searchIndexers(
	manager: Awaited<ReturnType<typeof getIndexerManager>>,
	criteria: MusicSearchCriteria & { query: string },
	askPlain?: AskPlain
): Promise<SearchResult> {
	const options = { searchSource: 'interactive', timeout: INTERACTIVE_SEARCH_TIMEOUT_MS } as const;
	const result = await manager.search(criteria, options);
	const plain = askPlain && plainSpelling(criteria.query);
	if (!plain) return result;

	const isFound = (release: { protocol: string }) => release.protocol !== 'streaming';
	const askAgain =
		askPlain === 'if-nothing-found'
			? // A failed search is left as it is: it is not known what it would have
				// found. An answer from the cache names no indexer and is never empty.
				result.indexerResults.length > 0 &&
				result.indexerResults.every((answer) => !answer.error && !answer.results.some(isFound))
			: !result.releases.some((release) => isShownLink(release.guid, askPlain.unlessListed));
	if (!askAgain) return result;

	try {
		const second = await manager.search({ ...criteria, query: plain }, options);
		// Without a release from it, report the search for the name as it is.
		return second.releases.some(isFound) ? second : result;
	} catch (error) {
		logger.warn(
			{ query: plain, error: error instanceof Error ? error.message : String(error) },
			'[MusicSearch] search without accents failed'
		);
		return result;
	}
}

/** Below this a title is a different record, not a sloppy match. */
const RELEVANCE_FLOOR = 0.55;

/**
 * Rank candidates for **one** album.
 *
 * Relevance comes first, and that ordering is the whole point: seeders alone
 * put a well-seeded *different* album by the same artist on top (measured -
 * "Human After All" with 156 seeders outranked the searched-for "Discovery"
 * with 251). So a release must plausibly be this album, then be audio, then be
 * well seeded, then be big.
 */
export function rankCandidates<T extends MusicReleaseCandidate>(candidates: T[]): T[] {
	return [...candidates].sort((a, b) => {
		// 1. Is it this album at all? A rejected FLAC of the wrong album is noise.
		const relevantA = (a.relevance ?? 0) >= RELEVANCE_FLOOR;
		const relevantB = (b.relevance ?? 0) >= RELEVANCE_FLOOR;
		if (relevantA !== relevantB) return relevantA ? -1 : 1;

		// 2. Does the quality profile accept it? Only then does quality matter.
		if ((a.accepted ?? true) !== (b.accepted ?? true)) return a.accepted ? -1 : 1;

		// 3. Quality is the ranking: the profile's ladder rung first, then the
		// tie-break score inside that rung. Seeders never outrank quality - a
		// fallback to a lower rung is `allowFallback` on the profile, not a
		// well-seeded worse copy.
		// `-1` means "no rung matched" everywhere else; a streaming release is
		// accepted without a rung, so both must sit below every real tier
		// rather than sorting first.
		const tierA = a.tierIndex !== undefined && a.tierIndex >= 0 ? a.tierIndex : 99;
		const tierB = b.tierIndex !== undefined && b.tierIndex >= 0 ? b.tierIndex : 99;
		const tier = tierA - tierB;
		if (tier !== 0) return tier;
		const score = (b.score ?? 0) - (a.score ?? 0);
		if (score !== 0) return score;

		// 4. Equal quality: category, then seeders (availability breaks ties only).
		if (a.isAudioCategory !== b.isAudioCategory) return a.isAudioCategory ? -1 : 1;
		const seeders = (b.seeders ?? 0) - (a.seeders ?? 0);
		if (seeders !== 0) return seeders;
		return (b.size ?? 0) - (a.size ?? 0);
	});
}

/**
 * The general indexer search is asked for everything and the list is cut here:
 * its own ranking weighs seeders, age and video sizes, not the music profile.
 * Soulseek answers never counted against the limit and still do not.
 */
function cutToLimit<T extends MusicReleaseCandidate>(ranked: T[], limit: number): T[] {
	let fromIndexers = 0;
	return ranked.filter((candidate) => candidate.protocol === 'soulseek' || ++fromIndexers <= limit);
}

/**
 * Release titles carry year/format noise ("Daft Punk Discovery 2001 FLAC 88"), so
 * a whole-string similarity scores the right album badly. Containment on the
 * normalized album name is the useful signal; similarity is the fallback for a
 * misspelt or reordered title. Very short album names ("U") are excluded from
 * containment, where they would match half the catalogue.
 */
export function albumRelevance(releaseTitle: string, albumTitle: string): number {
	return Math.max(
		...compareSpellings(albumTitle, releaseTitle).map(([album, release]) =>
			relevanceAsWritten(release, album)
		)
	);
}

function relevanceAsWritten(releaseTitle: string, albumTitle: string): number {
	const [name, release] = inSharedScripts(albumTitle, releaseTitle);
	const hay = normalizeTitleForMatch(release);
	const needle = normalizeTitleForMatch(name);
	if (!hay || !needle) return 0;
	if (isTelling(needle) && hay.includes(needle)) return 1;
	return calculateTitleSimilarity(hay, needle);
}

/**
 * Below this a hit is a different album - the indexer matched one word of
 * "artist album" and returned the rest of its music catalogue. Measured on
 * "Chris Webby Asylum": 28 of 30 rows were other artists (relevance 0.05-0.11)
 * and drowned the two real releases (1.0).
 */
export const MIN_ALBUM_RELEVANCE = 0.5;

/** What a track-release title is allowed to contain to count as this song. */
export function trackRelevance(
	releaseTitle: string,
	trackTitle: string,
	albumTitle: string
): number {
	// The two names are spelled as one text so that both are spelled the same way.
	// A title may hold any character, so they are cut apart by counting the NULs.
	const trackParts = trackTitle.split('\0').length;
	return Math.max(
		...compareSpellings(`${trackTitle}\0${albumTitle}`, releaseTitle).map(([names, release]) => {
			const parts = names.split('\0');
			const track = parts.slice(0, trackParts).join('\0');
			const album = parts.slice(trackParts).join('\0');
			return trackRelevanceAsWritten(release, track, album);
		})
	);
}

function trackRelevanceAsWritten(
	releaseTitle: string,
	trackTitle: string,
	albumTitle: string
): number {
	const [name, release] = inSharedScripts(trackTitle, releaseTitle);
	const hay = normalizeTitleForMatch(release);
	const song = normalizeTitleForMatch(name);
	if (!hay || !song) return 0;
	// A single names the song; an album rip names the album that contains it.
	if (isTelling(song) && hay.includes(song)) return 1;
	const [albumName, albumRelease] = inSharedScripts(albumTitle, releaseTitle);
	const album = normalizeTitleForMatch(albumName);
	if (isTelling(album) && normalizeTitleForMatch(albumRelease).includes(album)) return 0.9;
	return calculateTitleSimilarity(hay, song);
}

/** Drop the noise before it reaches the UI or the candidate count. */
export function relevantAlbumCandidates(
	candidates: MusicReleaseCandidate[]
): MusicReleaseCandidate[] {
	return candidates.filter((candidate) => (candidate.relevance ?? 0) >= MIN_ALBUM_RELEVANCE);
}

/**
 * A release this album already rejected must not come back on the next search.
 * The grab path checks again, so a direct guid grab cannot skip it.
 */
async function notBlocklistedFor(albumId: string) {
	const blocked = await blocklistService.getBlockedIdentifiers(undefined, undefined, albumId);
	return (candidate: MusicReleaseCandidate) =>
		!(candidate.infoHash && blocked.blockedHashes.has(candidate.infoHash)) &&
		!blocked.blockedTitles.has(candidate.title);
}

/**
 * Interactive release search for one stored album.
 *
 * This is the music counterpart of the movie/TV interactive search: it resolves
 * the album's artist and title from the library (never from the client), builds
 * MusicSearchCriteria - artist and album as separate fields, which is what the
 * indexer templates consume - and returns ranked candidates. It does not grab;
 * grabbing needs the download-monitor seam a music row does not have yet.
 */
export class MusicSearchService {
	async searchForAlbum(
		albumId: string,
		options: {
			limit?: number;
			profile?: MusicQualityProfile;
			soulseek?: boolean;
			askPlain?: AskPlain;
		} = {}
	): Promise<{
		albumId: string;
		title: string;
		artist: string;
		profile: { id: string; name: string };
		candidates: MusicReleaseCandidate[];
		meta: MusicSearchMeta;
	}> {
		const row = db
			.select({
				title: albums.title,
				year: albums.year,
				artist: artists.name
			})
			.from(albums)
			.innerJoin(artists, eq(albums.artistId, artists.id))
			.where(eq(albums.id, albumId))
			.get();
		if (!row) throw new NotFoundError('Album', albumId);

		// The album's own ladder, else its artist's, else the install default.
		const profile = options.profile ?? musicProfileService.resolveForAlbum(albumId);

		const manager = await getIndexerManager();

		// Soulseek is a second *source*, not a second search engine, and it is
		// opt-in per call: every query spends the network's scarcest resource and
		// can be answered with a ban. Interactive search asks for it; automation
		// asks only after the trackers came back empty.
		//
		// It runs beside the indexer search rather than after it: the network
		// takes tens of seconds to answer, and a person waiting for a search
		// should not pay both waits in sequence.
		const soulseekStart = Date.now();
		let soulseekError: string | undefined;
		const soulseek = (await useSoulseek(options.soulseek))
			? soulseekSearchService.searchForAlbum(albumId, profile).catch((error) => {
					soulseekError = error instanceof Error ? error.message : String(error);
					logger.warn({ albumId, error: soulseekError }, '[MusicSearch] Soulseek search failed');
					return { candidates: [], requests: new Map() };
				})
			: null;

		const result = await searchIndexers(
			manager,
			{
				searchType: 'music',
				query: musicSearchQuery(row.artist, row.title),
				artist: row.artist,
				album: row.title,
				year: row.year ?? undefined,
				categories: getCategoriesForSearchType('music')
			},
			options.askPlain
		);

		const candidates = toCandidates(
			result.releases ?? [],
			profile,
			(release) => albumRelevance(release.title, row.title),
			{ albumId, artist: row.artist, titles: [row.title] }
		);
		let soulseekMeta: { count: number; durationMs: number; error?: string } | null = null;
		if (soulseek) {
			const soulseekResult = await soulseek;
			candidates.push(...soulseekResult.candidates);
			soulseekMeta = {
				count: soulseekResult.candidates.length,
				durationMs: Date.now() - soulseekStart,
				error: soulseekError
			};
		}

		const relevant = relevantAlbumCandidates(candidates);
		const notBlocklisted = await notBlocklistedFor(albumId);
		const allowed = relevant.filter(
			(candidate) =>
				notBlocklisted(candidate) &&
				// A stream candidate from the library indexer must name THIS album;
				// a same-titled album's stream would otherwise be selected.
				(candidate.protocol !== 'streaming' ||
					parseMusicStreamUrl(candidate.downloadUrl ?? '')?.albumId === albumId)
		);

		logger.info(
			{
				albumId,
				artist: row.artist,
				album: row.title,
				found: candidates.length,
				kept: relevant.length
			},
			'[MusicSearch] album release search'
		);

		const ranked = cutToLimit(rankCandidates(allowed), options.limit ?? 30);
		return {
			albumId,
			title: row.title,
			artist: row.artist,
			profile: { id: profile.id, name: profile.name },
			candidates: ranked,
			meta: buildSearchMeta(result, relevant.length, ranked, soulseekMeta)
		};
	}

	/**
	 * Interactive release search for one track - the music counterpart of the
	 * per-episode search. A song comes from a single that names it or from the
	 * album that contains it; both are matches, nothing else is.
	 */
	async searchForTrack(
		trackId: string,
		options: {
			limit?: number;
			profile?: MusicQualityProfile;
			soulseek?: boolean;
			/** Take what Soulseek answered to the last search for this track. */
			reuseSoulseek?: boolean;
		} = {}
	): Promise<{
		trackId: string;
		title: string;
		albumTitle: string;
		artist: string;
		profile: { id: string; name: string };
		candidates: MusicReleaseCandidate[];
		meta: MusicSearchMeta;
	}> {
		const row = db
			.select({
				title: tracks.title,
				albumTitle: albums.title,
				year: albums.year,
				artist: artists.name,
				albumId: albums.id
			})
			.from(tracks)
			.innerJoin(albums, eq(tracks.albumId, albums.id))
			.innerJoin(artists, eq(albums.artistId, artists.id))
			.where(eq(tracks.id, trackId))
			.get();
		if (!row) throw new NotFoundError('Track', trackId);

		const profile = options.profile ?? musicProfileService.resolveForAlbum(row.albumId);

		const manager = await getIndexerManager();
		// Same rule as the album search: the network is asked beside the
		// indexers, never instead of them, and only when the caller wants it.
		const soulseekStart = Date.now();
		let soulseekError: string | undefined;
		const soulseek = (await useSoulseek(options.soulseek))
			? soulseekSearchService
					.searchForTrack(trackId, profile, { reuse: options.reuseSoulseek })
					.catch((error) => {
						soulseekError = error instanceof Error ? error.message : String(error);
						logger.warn(
							{ trackId, error: soulseekError },
							'[MusicSearch] Soulseek track search failed'
						);
						return { candidates: [], requests: new Map() };
					})
			: null;

		const result = await searchIndexers(
			manager,
			{
				searchType: 'music',
				query: musicSearchQuery(row.artist, row.title),
				artist: row.artist,
				album: row.albumTitle,
				year: row.year ?? undefined,
				categories: getCategoriesForSearchType('music')
			},
			'if-nothing-found'
		);

		const candidates = toCandidates(
			result.releases ?? [],
			profile,
			(release) => trackRelevance(release.title, row.title, row.albumTitle),
			{ albumId: row.albumId, artist: row.artist, titles: [row.albumTitle, row.title] }
		);
		let soulseekMeta: { count: number; durationMs: number; error?: string } | null = null;
		if (soulseek) {
			const soulseekResult = await soulseek;
			candidates.push(...soulseekResult.candidates);
			soulseekMeta = {
				count: soulseekResult.candidates.length,
				durationMs: Date.now() - soulseekStart,
				error: soulseekError
			};
		}
		const relevant = relevantAlbumCandidates(candidates);
		// A track is grabbed as its album, so the album's blocklist applies.
		const allowed = relevant.filter(await notBlocklistedFor(row.albumId));

		logger.info(
			{
				trackId,
				artist: row.artist,
				track: row.title,
				album: row.albumTitle,
				found: candidates.length,
				kept: relevant.length
			},
			'[MusicSearch] track release search'
		);

		const ranked = cutToLimit(rankCandidates(allowed), options.limit ?? 30);
		return {
			trackId,
			title: row.title,
			albumTitle: row.albumTitle,
			artist: row.artist,
			profile: { id: profile.id, name: profile.name },
			candidates: ranked,
			meta: buildSearchMeta(result, relevant.length, ranked, soulseekMeta)
		};
	}

	/**
	 * Interactive release search for a whole discography - the music counterpart
	 * of the multi-season pack search. One query for the artist, then every hit
	 * is filed under the album it names; hits that name no album of theirs are
	 * noise and dropped.
	 */
	async searchForArtist(
		artistId: string,
		options: { limit?: number; profile?: MusicQualityProfile } = {}
	): Promise<{
		artistId: string;
		artist: string;
		candidates: Array<MusicReleaseCandidate & { albumId: string; albumTitle: string }>;
		/** Null when the artist has no albums, so nothing was searched. */
		meta: MusicSearchMeta | null;
	}> {
		const profile = options.profile ?? musicProfileService.resolveForArtist(artistId);
		const artistRow = db
			.select({ name: artists.name })
			.from(artists)
			.where(eq(artists.id, artistId))
			.get();
		if (!artistRow) throw new NotFoundError('Artist', artistId);

		const albumRows = db
			.select({ id: albums.id, title: albums.title })
			.from(albums)
			.where(eq(albums.artistId, artistId))
			.all();
		if (albumRows.length === 0) {
			return { artistId, artist: artistRow.name, candidates: [], meta: null };
		}

		const manager = await getIndexerManager();
		const result = await searchIndexers(
			manager,
			{
				searchType: 'music',
				query: musicSearchQuery(artistRow.name),
				artist: artistRow.name,
				categories: getCategoriesForSearchType('music')
			},
			'if-nothing-found'
		);

		const filed: Array<MusicReleaseCandidate & { albumId: string; albumTitle: string }> = [];
		for (const release of result.releases ?? []) {
			const match = bestAlbumMatch(release.title, albumRows);
			if (!match) continue;
			const [candidate] = toCandidates([release], profile, () => match.relevance, {
				albumId: match.albumId,
				artist: artistRow.name,
				titles: [match.albumTitle]
			});
			if (candidate)
				filed.push({ ...candidate, albumId: match.albumId, albumTitle: match.albumTitle });
		}

		// Each release is grabbed for the album it is filed under, so that album's
		// blocklist applies. One query per album with a hit.
		const filters = new Map<string, Awaited<ReturnType<typeof notBlocklistedFor>>>();
		for (const albumId of new Set(filed.map((candidate) => candidate.albumId))) {
			filters.set(albumId, await notBlocklistedFor(albumId));
		}
		const allowed = filed.filter((candidate) => filters.get(candidate.albumId)!(candidate));

		logger.info(
			{
				artistId,
				artist: artistRow.name,
				albums: albumRows.length,
				found: (result.releases ?? []).length,
				kept: filed.length
			},
			'[MusicSearch] artist release search'
		);

		const ranked = cutToLimit(rankCandidates(allowed), options.limit ?? 60);
		return {
			artistId,
			artist: artistRow.name,
			candidates: ranked,
			meta: buildSearchMeta(result, filed.length, ranked, null)
		};
	}
}

/** The album a release belongs to, if any - the filing rule for a discography search. */
export function bestAlbumMatch(
	releaseTitle: string,
	albums: Array<{ id: string; title: string }>
): { albumId: string; albumTitle: string; relevance: number } | null {
	// A release that names an album as written stays with it; other spellings
	// only file what would otherwise be dropped.
	for (const relevanceOf of [relevanceAsWritten, albumRelevance]) {
		let best: { albumId: string; albumTitle: string; relevance: number } | null = null;
		for (const album of albums) {
			const relevance = relevanceOf(releaseTitle, album.title);
			if (!best || relevance > best.relevance) {
				best = { albumId: album.id, albumTitle: album.title, relevance };
			}
		}
		if (best && best.relevance >= MIN_ALBUM_RELEVANCE) {
			return { ...best, relevance: albumRelevance(releaseTitle, best.albumTitle) };
		}
	}
	return null;
}

/** One mapping from an indexer hit to what the interactive rows render. */
function toCandidates(
	releases: Array<{
		title: string;
		guid?: string | null;
		indexerId?: string | null;
		indexerName?: string | null;
		protocol?: string | null;
		size?: number | null;
		seeders?: number | null;
		leechers?: number | null;
		categories?: number[] | null;
		downloadUrl?: string | null;
		magnetUrl?: string | null;
		infoHash?: string | null;
		publishDate?: Date | null;
		torrent?: { minimumRatio?: number; minimumSeedTime?: number };
	}>,
	profile: MusicQualityProfile,
	relevanceOf: (release: { title: string }) => number,
	wanted: WantedMusic
): MusicReleaseCandidate[] {
	return releases.map((release) => {
		const categories = (release.categories ?? []).map(Number);
		const grade = gradeMusicRelease(profile, {
			title: release.title,
			size: release.size ?? null,
			protocol: release.protocol ?? null,
			categories
		});
		const anotherArtist = anotherArtistInFront(release.title, wanted);
		return {
			title: release.title,
			guid: release.guid ?? null,
			indexerId: release.indexerId ?? null,
			indexerName: release.indexerName ?? null,
			protocol: release.protocol ?? null,
			size: release.size ?? null,
			seeders: release.seeders ?? null,
			leechers: release.leechers ?? null,
			categories,
			downloadUrl: release.downloadUrl ?? null,
			magnetUrl: release.magnetUrl ?? null,
			infoHash: release.infoHash ?? null,
			minimumRatio: release.torrent?.minimumRatio,
			minimumSeedTime: release.torrent?.minimumSeedTime,
			publishDate: release.publishDate ?? new Date(0),
			isAudioCategory: categories.some(isAudioCategory),
			relevance: relevanceOf(release),
			format: grade.parsed.format,
			bitDepth: grade.parsed.bitDepth,
			bitrateKbps: grade.parsed.bitrateKbps,
			sampleRateKhz: grade.parsed.sampleRateKhz,
			score: grade.score,
			accepted: grade.accepted && !anotherArtist,
			tierIndex: grade.tierIndex,
			tierLabel: grade.tierLabel,
			reasons: anotherArtist
				? [
						`looks like another artist's version: the name starts with "${anotherArtist}"`,
						...grade.reasons
					]
				: grade.reasons,
			anotherArtist
		} satisfies MusicReleaseCandidate;
	});
}

export const musicSearchService = new MusicSearchService();

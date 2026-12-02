import { basename, dirname, resolve } from 'node:path';
import { getMediaParseStem } from './media-utils.js';
import {
	extractCompactAirDate,
	parseEpisodeMarker,
	parseSpecialNumbering
} from './episode-marker.js';
import { parseRelease } from '#lib/server/indexers/parser/ReleaseParser.js';
import type { ParsedRelease } from '#lib/server/indexers/parser/types.js';

export type SeriesType = 'standard' | 'anime' | 'daily';

export type ResolvedTvEpisodeIdentifier =
	| {
			numbering: 'standard';
			seasonNumber: number;
			episodeNumbers: number[];
	  }
	| {
			numbering: 'daily';
			airDate: string;
	  }
	| {
			numbering: 'absolute';
			absoluteEpisode: number;
	  };

interface ResolveTvEpisodeIdentifierOptions {
	filePath: string;
	fileName?: string;
	parsed?: ParsedRelease;
	seasonHint?: number;
	seriesType?: SeriesType | null;
}

interface EpisodeRecordLike {
	seasonNumber: number;
	episodeNumber: number;
	absoluteEpisodeNumber?: number | null;
	airDate?: string | null;
}

export function extractSeasonFromPath(pathValue: string): number | undefined {
	const normalizedPath = resolve(pathValue).replace(/\\/g, '/');

	// "Specials" folder name is treated as season 0.
	if (/(?:^|\/)specials?(?:\/|$)/i.test(normalizedPath)) {
		return 0;
	}

	// First pass: match season as a complete path segment boundary
	// e.g. /Season 1/, /s01/, /Season.1/
	const segmentPatterns = [
		/(?:^|\/)season[\s._-]*(\d{1,3})(?:\/|$)/i,
		/(?:^|\/)s(\d{1,3})(?:\/|$)/i
	];

	for (const pattern of segmentPatterns) {
		const match = normalizedPath.match(pattern);
		const season = match?.[1] ? parseInt(match[1], 10) : NaN;
		if (!isNaN(season)) {
			return season;
		}
	}

	// Second pass: scan each path segment for a standalone S-number token
	// Handles folder names like "[Group] Title S1 BD-BOX" or "Show S2 Complete"
	// Requires word boundary on both sides and must not be followed by an episode number
	for (const segment of normalizedPath.split('/')) {
		const match = segment.match(/\bS(\d{1,2})\b(?![\s._-]?E\d)/i);
		if (!match) continue;
		const season = parseInt(match[1], 10);
		if (!isNaN(season) && season >= 1 && season <= 30) {
			return season;
		}
	}

	return undefined;
}

function extractTrailingEpisodeToken(fileStem: string): number | undefined {
	const patterns = [
		/(?:^|[\s._-])(?:ep?|episode)[\s._-]*0*([1-9]\d{0,2})(?:v\d+)?$/i,
		/(?:^|[\s._-])0*([1-9]\d{0,2})(?:v\d+)?$/i
	];

	for (const pattern of patterns) {
		const match = fileStem.match(pattern);
		if (!match?.[1]) {
			continue;
		}

		const episode = parseInt(match[1], 10);
		if (!isNaN(episode) && episode > 0) {
			return episode;
		}
	}

	return undefined;
}

export function resolveTvEpisodeIdentifier(
	options: ResolveTvEpisodeIdentifierOptions
): ResolvedTvEpisodeIdentifier | null {
	const fileReference = options.fileName ?? options.filePath;
	const fileStem = getMediaParseStem(fileReference);
	const parsed = options.parsed ?? parseRelease(fileStem);
	const seasonHint = options.seasonHint ?? extractSeasonFromPath(options.filePath);
	const seriesType = options.seriesType ?? null;
	const episodeInfo = parsed.episode;

	if (
		episodeInfo?.season !== undefined &&
		episodeInfo.episodes &&
		episodeInfo.episodes.length > 0
	) {
		return {
			numbering: 'standard',
			seasonNumber: episodeInfo.season,
			episodeNumbers: episodeInfo.episodes
		};
	}

	if (episodeInfo?.isDaily && episodeInfo.airDate) {
		return {
			numbering: 'daily',
			airDate: episodeInfo.airDate
		};
	}

	const compactAirDate = extractCompactAirDate(fileStem);
	if (seriesType === 'daily' && compactAirDate) {
		return {
			numbering: 'daily',
			airDate: compactAirDate
		};
	}

	// Extras ("Show OVA2", "Show Special 03") are season 0 by definition. Read
	// them before the absolute/trailing-number fallbacks, which would otherwise
	// take the digits after the marker as a show-wide episode - or give up.
	const special = parseSpecialNumbering(fileStem);
	if (special) {
		return special;
	}

	if (episodeInfo?.isSeasonPack) {
		// Pack wording ("Complete Series", "S01-S05") is matched before SxxExx by
		// the release parser, which is right for a release title but wrong for a
		// single file inside the pack that still names its episode.
		const marker = parseEpisodeMarker(fileStem);
		return marker?.numbering === 'standard' ? marker : null;
	}

	if (episodeInfo?.absoluteEpisode !== undefined) {
		if (seriesType !== 'anime' && seasonHint !== undefined) {
			return {
				numbering: 'standard',
				seasonNumber: seasonHint,
				episodeNumbers: [episodeInfo.absoluteEpisode]
			};
		}

		return {
			numbering: 'absolute',
			absoluteEpisode: episodeInfo.absoluteEpisode
		};
	}

	const trailingEpisode = extractTrailingEpisodeToken(fileStem);
	if (trailingEpisode === undefined) {
		return null;
	}

	if (seriesType === 'anime') {
		return {
			numbering: 'absolute',
			absoluteEpisode: trailingEpisode
		};
	}

	if (seasonHint !== undefined) {
		return {
			numbering: 'standard',
			seasonNumber: seasonHint,
			episodeNumbers: [trailingEpisode]
		};
	}

	return null;
}

/**
 * Every numbering claim a single file makes, most specific first.
 *
 * Anime releases name the same episode twice - "Show - 29 (S02E01)" is the
 * show-wide episode 29 *and* season 2 episode 1. Libraries disagree about
 * where the season break lands: TMDB keeps Frieren as one 38-episode season,
 * while the "Cours" episode group splits it 28 + 10. Picking one claim and
 * discarding the other is what fails an entire pack on the shape the chosen
 * claim does not describe, so both are returned and the first one to match
 * the library wins.
 */
export function resolveTvEpisodeIdentifiers(
	options: ResolveTvEpisodeIdentifierOptions
): ResolvedTvEpisodeIdentifier[] {
	const primary = resolveTvEpisodeIdentifier(options);
	const identifiers: ResolvedTvEpisodeIdentifier[] = primary ? [primary] : [];

	if (primary?.numbering === 'standard') {
		const absoluteEpisode = extractAbsoluteClaim(
			getMediaParseStem(options.fileName ?? options.filePath)
		);
		if (absoluteEpisode !== undefined) {
			identifiers.push({ numbering: 'absolute', absoluteEpisode });
		}
	}

	return identifiers;
}

/**
 * Absolute-episode forms, in the same order the release parser tries them.
 * Used only to recover the second claim a name makes alongside its SxxEyy.
 */
const ABSOLUTE_CLAIM_PATTERNS: RegExp[] = [
	/\[(\d{2,4})\](?!\s*p)/i,
	/\s-\s(\d{2,4})(?:v\d+)?(?=\s|$)/,
	/[\s._-]E[Pp]?(\d{2,4})(?:[\s._-]|$)/,
	/\bEpisode[\s._-]?(\d{1,4})\b/i
];

function extractAbsoluteClaim(fileStem: string): number | undefined {
	for (const pattern of ABSOLUTE_CLAIM_PATTERNS) {
		const match = fileStem.match(pattern);
		const value = match?.[1] ? parseInt(match[1], 10) : NaN;
		if (!isNaN(value) && value > 0) {
			return value;
		}
	}
	return undefined;
}

export function matchEpisodesByIdentifier<T extends EpisodeRecordLike>(
	episodes: readonly T[],
	identifier: ResolvedTvEpisodeIdentifier
): T[] {
	switch (identifier.numbering) {
		case 'standard':
			return episodes.filter(
				(episode) =>
					episode.seasonNumber === identifier.seasonNumber &&
					identifier.episodeNumbers.includes(episode.episodeNumber)
			);
		case 'daily':
			return episodes.filter((episode) => episode.airDate === identifier.airDate);
		case 'absolute': {
			const exact = episodes.filter(
				(episode) => episode.absoluteEpisodeNumber === identifier.absoluteEpisode
			);
			if (exact.length > 0) {
				return exact;
			}

			// absoluteEpisodeNumber is not populated by any metadata flow today,
			// so exact absolute lookups miss. For a series with a single REGULAR
			// season the absolute number unambiguously names that season's
			// episode ("Episode 13 - <title>" in a one-season documentary,
			// absolute numbering in a one-season anime). Season 0 specials must
			// not make the series look multi-season (Cosmos has 14 of them).
			const regularSeasons = new Set(
				episodes
					.filter((episode) => episode.seasonNumber > 0)
					.map((episode) => episode.seasonNumber)
			);
			if (regularSeasons.size === 1) {
				const [seasonNumber] = regularSeasons;
				return episodes.filter(
					(episode) =>
						episode.seasonNumber === seasonNumber &&
						episode.episodeNumber === identifier.absoluteEpisode
				);
			}

			return exact;
		}
	}
}

/**
 * First candidate claim that resolves to episode rows. Empty when none do -
 * the caller then reports the file as unmatchable, exactly as before.
 */
export function matchEpisodesByIdentifiers<T extends EpisodeRecordLike>(
	episodes: readonly T[],
	identifiers: readonly ResolvedTvEpisodeIdentifier[]
): T[] {
	for (const identifier of identifiers) {
		const matched = matchEpisodesByIdentifier(episodes, identifier);
		if (matched.length > 0) {
			return matched;
		}
	}
	return [];
}

/**
 * Resolve a file against a library: every claim in order, direct numbering
 * first, then the queue-context index fallback. Returns the claim that hit,
 * so callers report which numbering they used instead of guessing.
 */
export function matchEpisodesForIdentifiers<T extends QueueEpisodeRecordLike>(
	episodes: readonly T[],
	queueContext: QueueContextLike,
	identifiers: readonly ResolvedTvEpisodeIdentifier[],
	contextEpisodes: readonly T[] = episodes
): { identifier: ResolvedTvEpisodeIdentifier; episodes: T[] } | null {
	for (const identifier of identifiers) {
		const direct = matchEpisodesByIdentifier(episodes, identifier);
		if (direct.length > 0) {
			return { identifier, episodes: direct };
		}

		const fromQueueContext = matchEpisodesFromQueueContext(
			contextEpisodes,
			queueContext,
			identifier
		);
		if (fromQueueContext.length > 0) {
			return { identifier, episodes: fromQueueContext };
		}
	}

	return null;
}

interface QueueEpisodeRecordLike extends EpisodeRecordLike {
	id: string;
}

interface QueueContextLike {
	/** Original release/torrent title, used as an identifier fallback source. */
	title?: string | null;
	/** Season number from the queue, used as a parse hint. */
	seasonNumber?: number | null;
	/** Ordered episode ids queued for this release. */
	episodeIds?: readonly string[] | null;
}

/**
 * Resolve a TV episode identifier by trying the file stem, then the queue
 * title, then the parent folder stem. This mirrors ImportService's fallback
 * chain so obfuscated provider basenames resolve exactly as conventional
 * import would resolve them.
 *
 * The caller owns any logging; this function is side-effect free and returns
 * the winning candidate source plus the stem that produced the identifier so
 * ImportService can preserve its existing fallback diagnostics.
 */
export function resolveEpisodeIdentifierWithFallback(
	videoFilePath: string,
	queueContext: QueueContextLike,
	seriesType: SeriesType
): {
	/** Most specific claim; kept for callers that only need one. */
	identifier: ResolvedTvEpisodeIdentifier;
	/** Every claim the winning candidate makes, best first. */
	identifiers: ResolvedTvEpisodeIdentifier[];
	source: 'file' | 'queueTitle' | 'parentFolder';
	stem: string;
} | null {
	const seasonHint = queueContext.seasonNumber ?? undefined;
	const candidates: Array<{
		source: 'file' | 'queueTitle' | 'parentFolder';
		value?: string | null;
	}> = [
		{ source: 'file', value: videoFilePath },
		{ source: 'queueTitle', value: queueContext.title },
		{ source: 'parentFolder', value: basename(dirname(videoFilePath)) }
	];
	const seenStems = new Set<string>();

	for (const candidate of candidates) {
		if (!candidate.value) continue;
		const stem = getMediaParseStem(candidate.value);
		const normalizedStem = stem.trim().toLowerCase();
		if (!normalizedStem || seenStems.has(normalizedStem)) {
			continue;
		}
		seenStems.add(normalizedStem);

		const parsed: ParsedRelease = parseRelease(stem);
		const identifiers = resolveTvEpisodeIdentifiers({
			filePath: videoFilePath,
			fileName: stem,
			parsed,
			seasonHint,
			seriesType
		});

		if (identifiers.length === 0) {
			continue;
		}

		return { identifier: identifiers[0], identifiers, source: candidate.source, stem };
	}

	return null;
}

/**
 * Queue-context fallback matching: when direct identifier matching misses,
 * interpret the parsed episode numbers as 1-based indices into the queued
 * episodes of the target season (sorted by episode number). This mirrors
 * ImportService's relative-index mapping for releases whose file numbering
 * does not line up with the library's episode numbers.
 *
 * Only standard numbering is eligible; absolute/daily identifiers return [].
 */
export function matchEpisodesFromQueueContext<T extends QueueEpisodeRecordLike>(
	seriesEpisodes: readonly T[],
	queueItem: QueueContextLike,
	identifier: ResolvedTvEpisodeIdentifier
): T[] {
	if (identifier.numbering !== 'standard') {
		return [];
	}

	const queuedEpisodeIds = queueItem.episodeIds ?? [];
	if (queuedEpisodeIds.length === 0) {
		return [];
	}

	const targetSeason = queueItem.seasonNumber ?? identifier.seasonNumber;
	if (targetSeason === undefined || targetSeason === null) {
		return [];
	}

	// Require season alignment before applying relative index mapping.
	if (identifier.seasonNumber !== targetSeason) {
		return [];
	}

	const queuedEpisodesInSeason = seriesEpisodes
		.filter(
			(episode) => queuedEpisodeIds.includes(episode.id) && episode.seasonNumber === targetSeason
		)
		.sort((a, b) => a.episodeNumber - b.episodeNumber);

	if (queuedEpisodesInSeason.length === 0) {
		return [];
	}

	const resolved = identifier.episodeNumbers
		.map((episodeNumber) => queuedEpisodesInSeason[episodeNumber - 1])
		.filter((episode): episode is T => Boolean(episode));

	if (resolved.length !== identifier.episodeNumbers.length) {
		return [];
	}

	// Deduplicate in case a release token repeats an episode number.
	const uniqueById = new Map(resolved.map((episode) => [episode.id, episode]));
	return [...uniqueById.values()];
}

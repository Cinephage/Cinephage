/**
 * What the import asks TMDB for: names for requests whose title is not in the
 * library (Seerr stores no titles), and the season lists of series the library
 * stores in another episode order. Neither fails the import, and both are
 * bounded in time, whatever TMDB does.
 */

import { createChildLogger } from '#lib/logging/index.js';
import { tmdb } from '#lib/server/tmdb.js';

const logger = createChildLogger({ module: 'SeerrImport', logDomain: 'system' });

const CONCURRENCY = 4;
const LOOKUP_TIMEOUT_MS = 10_000;
/** All lookups of one import together. A later run picks up what is left. */
const TOTAL_MS = 45_000;
/** All season reads of one import together, apart from the titles. */
const SEASONS_TOTAL_MS = 30_000;
/** This many failures in a row, one round's worth: TMDB is not there. */
const GIVE_UP_AFTER = CONCURRENCY;

export interface TitleWanted {
	mediaType: 'movie' | 'series';
	tmdbId: number;
}

export interface FoundTitle {
	title: string;
	posterPath: string | null;
	year: number | null;
}

/** What a request is called when nothing better is known. */
export const placeholderTitle = (tmdbId: number | null) => `TMDB ${tmdbId}`;

export const titleKey = (mediaType: string, tmdbId: number | null) => `${mediaType}:${tmdbId}`;

interface Details {
	title?: string;
	name?: string;
	poster_path?: string | null;
	release_date?: string;
	first_air_date?: string;
}

/**
 * Bounds a TMDB call. The client can wait on a rate limit or on another
 * caller's request, which the signal does not end.
 */
async function within<T>(ms: number, call: (signal: AbortSignal) => Promise<T>): Promise<T> {
	const controller = new AbortController();
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Promise<never>((_, reject) => {
		timer = setTimeout(() => {
			controller.abort();
			reject(new Error('TMDB did not answer in time'));
		}, ms);
	});
	try {
		return await Promise.race([call(controller.signal), timeout]);
	} finally {
		clearTimeout(timer);
	}
}

async function lookUp(
	{ mediaType, tmdbId }: TitleWanted,
	timeoutMs: number
): Promise<FoundTitle | null> {
	const details = (await within(timeoutMs, (signal) =>
		tmdb.fetch(`/${mediaType === 'movie' ? 'movie' : 'tv'}/${tmdbId}`, { signal })
	)) as Details;
	const title = mediaType === 'movie' ? details.title : details.name;
	if (!title) return null;
	const date = mediaType === 'movie' ? details.release_date : details.first_air_date;
	return {
		title,
		posterPath: details.poster_path ?? null,
		year: Number(date?.slice(0, 4)) || null
	};
}

/** The client only passes TMDB's message on, not the status. */
const isUnknownId = (error: unknown) =>
	error instanceof Error && /could not be found|\b404\b/.test(error.message);

/** The titles TMDB names, by `titleKey`. What it does not is left out. */
export async function lookUpTitles(wanted: TitleWanted[]): Promise<Map<string, FoundTitle>> {
	const found = new Map<string, FoundTitle>();
	const queue = [
		...new Map(wanted.map((item) => [titleKey(item.mediaType, item.tmdbId), item])).values()
	];
	if (queue.length === 0 || !(await tmdb.isConfigured())) return found;

	const deadline = Date.now() + TOTAL_MS;
	let failures = 0;
	// In rounds, so that a TMDB that is not there is asked one round only.
	while (queue.length > 0 && failures < GIVE_UP_AFTER) {
		const left = deadline - Date.now();
		if (left <= 0) break;
		const round = queue.splice(0, CONCURRENCY);
		const answered = await Promise.all(
			round.map(async (item) => {
				try {
					const title = await lookUp(item, Math.min(LOOKUP_TIMEOUT_MS, left));
					if (title) found.set(titleKey(item.mediaType, item.tmdbId), title);
					return true;
				} catch (error) {
					// An id TMDB does not have is an answer.
					return isUnknownId(error);
				}
			})
		);
		for (const answer of answered) failures = answer ? 0 : failures + 1;
	}
	if (queue.length > 0) {
		logger.warn(
			{ named: found.size, notAsked: queue.length },
			'[SeerrImport] Stopped asking TMDB for titles'
		);
	}
	return found;
}

/** Whether TMDB's numbering of these seasons of a series can be had. */
export type SeasonReader = (tmdbId: number, seasonNumbers: number[]) => Promise<boolean>;

/**
 * One per import. Reads ahead what `series-scope` reads again from the TMDB
 * cache, so that the wait is bounded; after a read that fails it asks no more.
 */
export function seasonReader(): SeasonReader {
	const read = new Set<string>();
	let spent = 0;
	let failed = false;
	return async (tmdbId, seasonNumbers) => {
		for (const seasonNumber of seasonNumbers) {
			const key = `${tmdbId}:${seasonNumber}`;
			if (read.has(key)) continue;
			const left = SEASONS_TOTAL_MS - spent;
			if (failed || left <= 0) return false;
			const start = Date.now();
			try {
				await within(Math.min(LOOKUP_TIMEOUT_MS, left), () => tmdb.getSeason(tmdbId, seasonNumber));
			} catch (error) {
				// A season TMDB does not have is an answer.
				if (!isUnknownId(error)) {
					failed = true;
					logger.warn({ tmdbId, seasonNumber }, '[SeerrImport] Season could not be read from TMDB');
					return false;
				}
			} finally {
				spent += Date.now() - start;
			}
			read.add(key);
		}
		return true;
	};
}

/**
 * Tells whether an episode order has the episodes under the numbers that the
 * files of a show already carry.
 *
 * The numbers alone do not say so, nor does the size of the seasons: an order
 * with as many episodes can hold others. The air dates tell. The two sources
 * can date a whole show one day apart.
 */

import { isAiredEpisode } from '#lib/server/library/aired-episodes.js';

export interface NumberedEpisode {
	seasonNumber: number;
	episodeNumber: number;
	airDate?: string | null;
}

export interface FileEpisode extends NumberedEpisode {
	/** Unset when the caller does not know. */
	hasFile?: boolean;
}

export interface ListedEpisode extends NumberedEpisode {
	tmdbId?: number | null;
}

const DAY_MS = 24 * 60 * 60 * 1000;

const keyOf = ({ seasonNumber, episodeNumber }: NumberedEpisode) =>
	`${seasonNumber}x${episodeNumber}`;

const byNumber = (order: ListedEpisode[]) =>
	new Map(order.map((episode) => [keyOf(episode), episode]));

const isRegular = ({ seasonNumber }: NumberedEpisode) => seasonNumber > 0;

/** Specials are left out: the two sources seldom number them alike. */
const regularFiles = (files: FileEpisode[]) =>
	files.filter((file) => isRegular(file) && (file.hasFile || isAiredEpisode(file.airDate)));

function shiftDay(day: string | null | undefined, offset: number): string | null {
	const time = day ? new Date(day).getTime() + offset * DAY_MS : NaN;
	return Number.isNaN(time) ? null : new Date(time).toISOString().slice(0, 10);
}

const countOn = (episodes: NumberedEpisode[], day: string | null | undefined) =>
	episodes.filter((episode) => isRegular(episode) && episode.airDate === day).length;

/**
 * Whether every number has an episode, and none whose day TMDB has elsewhere,
 * under the offset with which most of the days are found at TMDB.
 */
function fits(files: FileEpisode[], order: ListedEpisode[], listing: ListedEpisode[]): boolean {
	const ordered = byNumber(order);
	const days = new Set(listing.flatMap(({ airDate }) => airDate || []));
	const hasDay = (day: string | null) => day !== null && days.has(day);
	const found = [0, 1, -1].map((offset) => ({
		offset,
		count: files.filter(({ airDate }) => hasDay(shiftDay(airDate, offset))).length
	}));
	const most = Math.max(...found.map(({ count }) => count));
	return found.some(
		({ offset, count }) =>
			count === most &&
			files.every((file) => {
				const episode = ordered.get(keyOf(file));
				if (!episode) return false;
				const day = shiftDay(file.airDate, offset);
				// With the day nowhere, the sources disagree on the date, not on the episode.
				if (episode.airDate === day || !hasDay(day)) return true;
				// Without a date it can be one more episode of that day.
				return !episode.airDate && countOn(files, file.airDate) > countOn(listing, day);
			})
	);
}

/** The files under whose number an order has another episode than TMDB's own listing. */
export function findMoved(
	files: FileEpisode[],
	order: ListedEpisode[],
	listing: ListedEpisode[]
): FileEpisode[] {
	const [listed, ordered] = [byNumber(listing), byNumber(order)];
	return files.filter(
		(file) => listed.get(keyOf(file))?.tmdbId !== ordered.get(keyOf(file))?.tmdbId
	);
}

/**
 * Whether the dates say so for every number under which an order has another
 * episode than the listing: the file and that episode are of the same day, and
 * the two sources have as many episodes on it. Two of one day are taken to be in
 * the same sequence, such as those of a season released at once.
 */
function isEveryMoveDated(files: FileEpisode[], order: ListedEpisode[], listing: ListedEpisode[]) {
	const ordered = byNumber(order);
	const moved = findMoved(files, order, listing);
	// A daily show has an episode on the day before and after as well, so another
	// day only counts for a show of which TMDB has none of the days themselves.
	const offsets = files.some(({ airDate }) => countOn(listing, airDate) > 0) ? [0] : [1, -1];
	return offsets.some((offset) =>
		moved.every((file) => {
			const day = shiftDay(file.airDate, offset);
			return (
				day !== null &&
				ordered.get(keyOf(file))?.airDate === day &&
				countOn(files, file.airDate) === countOn(listing, day)
			);
		})
	);
}

/** Whether an order has the regular episodes of the listing in its sequence, only cut elsewhere. */
function isRecut(order: ListedEpisode[], listing: ListedEpisode[]): boolean {
	const sequence = (episodes: ListedEpisode[]) =>
		episodes
			.filter(isRegular)
			.sort((a, b) => a.seasonNumber - b.seasonNumber || a.episodeNumber - b.episodeNumber)
			.map(({ tmdbId }) => tmdbId);
	const listed = sequence(listing);
	const ordered = sequence(order);
	return ordered.length === listed.length && ordered.every((id, index) => id === listed[index]);
}

/** Whether TMDB's own listing has another episode, or none, under a number of the files. */
export function isMisnumbered(files: FileEpisode[], listing: ListedEpisode[]): boolean {
	return !fits(regularFiles(files), listing, listing);
}

/**
 * Whether another order has the episodes under the numbers of the files, for a
 * show whose listing at TMDB has not. Only an order that cuts the seasons
 * elsewhere is trusted, and one that leaves the files of specials where they are.
 */
export function isNumberedLikeFiles(
	files: FileEpisode[],
	order: ListedEpisode[],
	listing: ListedEpisode[]
): boolean {
	const specials = files.filter((file) => !isRegular(file) && file.hasFile);
	const keepsSpecials = findMoved(specials, order, listing).length === 0;
	const regular = regularFiles(files);
	return (
		keepsSpecials &&
		isRecut(order, listing) &&
		fits(regular, order, listing) &&
		isEveryMoveDated(regular, order, listing)
	);
}

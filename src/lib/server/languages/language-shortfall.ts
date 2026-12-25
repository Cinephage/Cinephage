/**
 * Audio-language shortfall verification (audio-language acquisition design
 * 2026-09-15, phase D).
 *
 * Compares the ffprobe ground truth stored on media files (the only
 * definitive audio evidence) against the item's effective audio preference
 * and maintains the `language_shortfall` flag on movies/series. The evidence
 * is the per-track inventory `mediaInfo.streams.audio`; a file without one
 * is judged on the summary `mediaInfo.audioLanguages`.
 *
 * Truth table (`evaluateShortfall`):
 *  - no probed audio languages (unknown)     → 'unknown'  (never punished)
 *  - no expectation (neutral preference)     → 'satisfied'
 *  - audio matches original (preferOriginal) or any preferred language
 *                                            → 'satisfied'
 *  - no match, but a track has no usable tag → 'unknown'  (never punished)
 *  - every track tagged, matches neither     → 'shortfall'
 * With `requireAll` a match means that every listed language is present.
 *
 * The stored flag depends on the files AND on the profile chain (item, library,
 * instance default), so it goes stale whenever a file is removed or a profile
 * changes. Readers therefore call the recalculation instead of trusting the
 * column; it only writes when the value actually changed.
 *
 * Never throws; a failed recalculation leaves the flag untouched.
 */

import { db } from '#lib/server/db/index.js';
import { episodeFiles, episodes, movieFiles, movies, series } from '#lib/server/db/schema.js';
import { and, eq, isNull, ne, or } from 'drizzle-orm';
import {
	languageMatches,
	originalLanguageCounts,
	type EffectiveAudioPreference
} from './audio-preference';
import { resolveAudioPreferenceForItem } from './audio-preference-resolver';
import { createChildLogger } from '#lib/logging/index.js';
import type { StreamInventory } from '#lib/types/playback.js';

const logger = createChildLogger({ logDomain: 'scans' as const });

export type ShortfallEvaluation = 'satisfied' | 'shortfall' | 'unknown';

function usable(tag: unknown): tag is string {
	return typeof tag === 'string' && tag.trim() !== '' && tag.trim().toLowerCase() !== 'und';
}

/**
 * `audioLanguages` holds one entry per audio track. An entry without a usable
 * tag (missing, empty, `und`) stands for a track whose language is not known.
 */
export function evaluateShortfall(
	preference: EffectiveAudioPreference,
	audioLanguages: Array<string | undefined | null>
): ShortfallEvaluation {
	const probed = audioLanguages.filter(usable);
	if (probed.length === 0) return 'unknown';

	const hasOriginalSignal = originalLanguageCounts(preference);
	if (preference.languages.length === 0 && !hasOriginalSignal) return 'satisfied';

	// A track without a usable tag may hold any language, the wanted one
	// included. The tagged tracks can still prove the preference met; they are
	// no longer taken as proof that it is missed. Deliberately one rule for
	// every case: untagged tracks are not counted against the number of
	// languages a requireAll list still misses.
	const unmet: ShortfallEvaluation =
		probed.length < audioLanguages.length ? 'unknown' : 'shortfall';

	// requireAll: every listed language must be in the probed audio, not just one.
	if (preference.requireAll === true && preference.languages.length > 0) {
		const missing = preference.languages.filter(
			(pref) => !probed.some((tag) => languageMatches(tag, pref))
		);
		return missing.length === 0 ? 'satisfied' : unmet;
	}

	if (
		(hasOriginalSignal &&
			probed.some((tag) => languageMatches(tag, preference.originalLanguage!))) ||
		(preference.languages.length > 0 &&
			probed.some((tag) => preference.languages.some((pref) => languageMatches(tag, pref))))
	) {
		return 'satisfied';
	}
	return unmet;
}

function neutralPreference(preference: EffectiveAudioPreference): boolean {
	return (
		preference.languages.length === 0 && !(preference.preferOriginal && preference.originalLanguage)
	);
}

/**
 * The language tag of every probed audio track of a file, `undefined` for a
 * track without one.
 *
 * `mediaInfo.audioLanguages` lists the tagged tracks only (the probe drops a
 * track without a language tag), so on its own it cannot tell a fully tagged
 * file from one with an extra track of unknown language. The per-track
 * inventory can. Files probed before the inventory existed, and probed
 * `.strm` targets, only have the summary and are judged on that. So is a
 * stored inventory that cannot be read: this must not turn into a failed
 * recalculation.
 */
export function probedAudioTrackLanguages(
	mediaInfo: { audioLanguages?: string[]; streams?: StreamInventory } | null | undefined
): Array<string | undefined> {
	const inventory = mediaInfo?.streams;
	if (inventory && !inventory.approximate && Array.isArray(inventory.audio)) {
		return inventory.audio.map((track) => track.language);
	}
	return mediaInfo?.audioLanguages ?? [];
}

/** Recalculate and persist the movie's shortfall flag. Returns the flag. */
export async function recalculateMovieShortfall(movieId: string): Promise<boolean> {
	try {
		const files = await db
			.select({ mediaInfo: movieFiles.mediaInfo })
			.from(movieFiles)
			.where(eq(movieFiles.movieId, movieId));
		const preference = await resolveAudioPreferenceForItem('movie', movieId);
		const short =
			files.length > 0 &&
			!neutralPreference(preference) &&
			files.some(
				(file) =>
					evaluateShortfall(preference, probedAudioTrackLanguages(file.mediaInfo)) === 'shortfall'
			);
		await db
			.update(movies)
			.set({ languageShortfall: short })
			.where(
				and(
					eq(movies.id, movieId),
					or(isNull(movies.languageShortfall), ne(movies.languageShortfall, short))
				)
			);
		return short;
	} catch (error) {
		logger.warn(
			{ movieId, error: error instanceof Error ? error.message : String(error) },
			'Movie language shortfall recalculation failed; flag left unchanged'
		);
		return false;
	}
}

/** Recalculate and persist the series' shortfall flag across episode files. */
export async function recalculateSeriesShortfall(seriesId: string): Promise<boolean> {
	try {
		const files = await db
			.select({ mediaInfo: episodeFiles.mediaInfo })
			.from(episodeFiles)
			.where(eq(episodeFiles.seriesId, seriesId));
		const preference = await resolveAudioPreferenceForItem('series', seriesId);
		// Series-level flag: any episode file with a probed contradiction.
		const short =
			files.length > 0 &&
			!neutralPreference(preference) &&
			files.some(
				(file) =>
					evaluateShortfall(preference, probedAudioTrackLanguages(file.mediaInfo)) === 'shortfall'
			);
		await db
			.update(series)
			.set({ languageShortfall: short })
			.where(
				and(
					eq(series.id, seriesId),
					or(isNull(series.languageShortfall), ne(series.languageShortfall, short))
				)
			);
		return short;
	} catch (error) {
		logger.warn(
			{ seriesId, error: error instanceof Error ? error.message : String(error) },
			'Series language shortfall recalculation failed; flag left unchanged'
		);
		return false;
	}
}

/** Recalculate by episode's owning series (episode files carry the evidence). */
export async function recalculateShortfallForEpisode(episodeId: string): Promise<boolean> {
	try {
		const [row] = await db
			.select({ seriesId: episodes.seriesId })
			.from(episodes)
			.where(eq(episodes.id, episodeId))
			.limit(1);
		if (!row?.seriesId) return false;
		return recalculateSeriesShortfall(row.seriesId);
	} catch {
		return false;
	}
}

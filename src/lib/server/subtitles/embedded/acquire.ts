/**
 * Satisfy missing subtitle requirements from the video's own subtitle
 * tracks before any provider is searched.
 *
 * Off unless the language settings enable it. A requirement the video
 * cannot satisfy is remembered for a day, so the scheduled missing-subtitles
 * task does not re-read every file (or re-run OCR) on each pass.
 */

import { createChildLogger } from '#lib/logging/index.js';
import { requirementKey, type SubtitleRequirement } from '#lib/shared/language-profile.js';
import { getLanguageSettingsService } from '../services/LanguageSettingsService.js';
import { getSubtitleDownloadService } from '../services/SubtitleDownloadService.js';
import { resetSearchFailure } from '../subtitle-search-state.js';
import type { SubtitleDownloadResult } from '../types.js';
import type { EmbeddedExtractOptions } from './extract.js';
import { TrackReads } from './track-reads.js';

const logger = createChildLogger({ logDomain: 'subtitles' as const });

/** How long a requirement the video could not satisfy is not tried again. */
const RETRY_AFTER_MS = 24 * 60 * 60 * 1000;
const unsatisfiable = new Map<string, number>();

export interface EmbeddedAcquisition {
	extracted: Array<{ requirement: SubtitleRequirement; result: SubtitleDownloadResult }>;
	/** Requirements still missing, for the provider search */
	remaining: SubtitleRequirement[];
}

/** Forget remembered failures (tests, or after the settings change). */
export function resetEmbeddedAttempts(): void {
	unsatisfiable.clear();
}

export async function extractMissingFromEmbeddedTracks(
	ownerType: 'movie' | 'episode',
	ownerId: string,
	missing: SubtitleRequirement[]
): Promise<EmbeddedAcquisition> {
	const none: EmbeddedAcquisition = { extracted: [], remaining: missing };
	if (missing.length === 0) return none;

	const settings = await getLanguageSettingsService().get();
	const opts: EmbeddedExtractOptions = {
		allowText: settings.extractEmbeddedTextSubtitles,
		allowImage: settings.extractEmbeddedImageSubtitles
	};
	if (!opts.allowText && !opts.allowImage) return none;

	const downloadService = getSubtitleDownloadService();
	const extracted: EmbeddedAcquisition['extracted'] = [];
	const remaining: SubtitleRequirement[] = [];
	const now = Date.now();
	const keyOf = (requirement: SubtitleRequirement) =>
		`${ownerType}:${ownerId}:${requirementKey(requirement)}:${opts.allowText}:${opts.allowImage}`;
	const triedRecently = (requirement: SubtitleRequirement) =>
		(unsatisfiable.get(keyOf(requirement)) ?? 0) > now;
	// The video is read once for all of them when it has no usable index.
	opts.search = {
		requirements: missing.filter((requirement) => !triedRecently(requirement)),
		reads: new TrackReads()
	};

	for (const requirement of missing) {
		if (triedRecently(requirement)) {
			remaining.push(requirement);
			continue;
		}
		try {
			const result =
				ownerType === 'movie'
					? await downloadService.extractEmbeddedForMovie(ownerId, requirement, opts)
					: await downloadService.extractEmbeddedForEpisode(ownerId, requirement, opts);
			if (result) {
				extracted.push({ requirement, result });
				await resetSearchFailure(ownerType, ownerId, requirementKey(requirement));
				logger.info(
					{ ownerType, ownerId, language: result.language, path: result.path },
					'Missing subtitle written out from an embedded track'
				);
				continue;
			}
		} catch (error) {
			logger.warn(
				{
					ownerType,
					ownerId,
					requirement: requirementKey(requirement),
					error: error instanceof Error ? error.message : String(error)
				},
				'Could not write out an embedded subtitle track'
			);
		}
		unsatisfiable.set(keyOf(requirement), now + RETRY_AFTER_MS);
		remaining.push(requirement);
	}
	return { extracted, remaining };
}

/**
 * Which subtitle requirements a video already meets with its own tracks.
 *
 * Works from the media info stored at scan time, so it never opens the video.
 * That is also its limit: a track is judged by its language, flags and title,
 * not by how many lines it holds.
 */

import { normalizeLanguageTag } from '#lib/server/languages/normalize.js';
import type { SubtitleRequirement } from '#lib/shared/language-profile.js';
import type { StreamInventory } from '#lib/types/playback.js';
import { matchesRequirement, type SubtitleLike } from '../requirement-matcher.js';
import { classifySubtitleTrack } from './track-flags.js';

interface StoredMediaInfo {
	subtitleLanguages?: string[];
	streams?: StreamInventory;
}

/** A media file row, as far as its embedded subtitles are concerned. */
export interface FileWithMediaInfo {
	mediaInfo?: StoredMediaInfo | null;
	isPlaceholder?: boolean | null;
}

/** The embedded subtitle tracks of one file that can satisfy a requirement. */
export function embeddedSubtitlesOf(mediaInfo: StoredMediaInfo | null | undefined): SubtitleLike[] {
	const inventory = mediaInfo?.streams;
	if (inventory && !inventory.approximate) {
		return inventory.subtitle.flatMap((track) => {
			const flags = classifySubtitleTrack(track);
			if (flags.commentary) return [];
			return [
				{
					language: normalizeLanguageTag(track.language),
					isForced: flags.forced,
					isHearingImpaired: flags.hearingImpaired
				}
			];
		});
	}
	// Files probed before the per-track inventory existed only list languages.
	return (mediaInfo?.subtitleLanguages ?? []).map((language) => ({
		language: normalizeLanguageTag(language)
	}));
}

/**
 * For each requirement, whether the video's own tracks meet it. An item with
 * several files (one per quality) needs the track in every one of them: a
 * track in the 4K file is of no use to someone playing the 1080p one.
 */
export function embeddedFlags(
	requirements: SubtitleRequirement[],
	files: FileWithMediaInfo[]
): boolean[] {
	const tracksByFile = files
		.filter((file) => file.isPlaceholder !== true)
		.map((file) => embeddedSubtitlesOf(file.mediaInfo));
	return requirements.map(
		(requirement) =>
			tracksByFile.length > 0 &&
			tracksByFile.every((tracks) => tracks.some((track) => matchesRequirement(track, requirement)))
	);
}

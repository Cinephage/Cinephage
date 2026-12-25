/** Names of recorded files, and what they take from the guide. */

import { access } from 'node:fs/promises';
import { join } from 'node:path';
import { sanitizeMusicSegment } from '#lib/server/music/paths.js';
import type { EpgDvrMetadata } from '#lib/types/livetv.js';

/** `S01E02`, from either way XMLTV guides number episodes. */
export function episodeOf(metadata: EpgDvrMetadata | null | undefined): string | null {
	for (const { system, value } of metadata?.episodeNumbers ?? []) {
		// `xmltv_ns` counts from zero, and may add totals: "0/3 . 1/10 . "
		const match =
			system === 'xmltv_ns'
				? value.match(/^\s*(\d+)[^.]*\.\s*(\d+)/)
				: value.match(/S\s*(\d+)\s*\.?\s*E[Pp]?\s*(\d+)/i);
		if (!match) continue;
		const [season, episode] = match
			.slice(1)
			.map((part) => String(Number(part) + (system === 'xmltv_ns' ? 1 : 0)).padStart(2, '0'));
		return `S${season}E${episode}`;
	}
	return null;
}

function localStamp(time: string): string {
	const date = new Date(time);
	const two = (value: number) => String(value).padStart(2, '0');
	return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())} ${two(date.getHours())}.${two(date.getMinutes())}`;
}

/** Windows refuses these, and a share may be read from there. */
const segment = (value: string) =>
	sanitizeMusicSegment(
		value
			.replace(/[<>:"|?*]/g, ' ')
			.replace(/\s+/g, ' ')
			.slice(0, 120)
	);

/**
 * `Title/Title - S01E02 - Episode.ts`, or `Title/Title - 2026-12-24 20.55.ts`:
 * both are names Plex and Jellyfin understand.
 */
export async function newRecordingPath(
	folder: string,
	recording: {
		title: string;
		episode: string | null;
		episodeTitle: string | null;
		startTime: string;
	}
): Promise<string> {
	const title = segment(recording.title);
	const name = segment(
		[title, recording.episode ?? localStamp(recording.startTime), recording.episodeTitle]
			.filter(Boolean)
			.join(' - ')
	);
	for (let copy = 1; ; copy++) {
		const path = join(folder, title, `${name}${copy > 1 ? ` (${copy})` : ''}.ts`);
		const taken = await access(path).then(
			() => true,
			() => false
		);
		if (!taken) return path;
	}
}

/** What the qualities of Radarr and Sonarr are called here. */

import type { Resolution, Source } from '#lib/server/scoring/types.js';
import type { ArrQuality } from './ArrClient.js';

export function toResolution(lines: number): Resolution | null {
	if (lines >= 2160) return '2160p';
	if (lines >= 1080) return '1080p';
	if (lines >= 720) return '720p';
	if (lines > 0) return '480p';
	return null;
}

const SOURCES: Record<string, Source> = {
	cam: 'cam',
	telesync: 'telesync',
	telecine: 'telecine',
	dvd: 'dvd',
	tv: 'hdtv',
	television: 'hdtv',
	televisionraw: 'hdtv',
	webdl: 'webdl',
	web: 'webdl',
	webrip: 'webrip',
	bluray: 'bluray',
	blurayraw: 'remux'
};

/** Null for a quality nothing here compares to: full discs, workprints, unknown. */
export function toQuality(quality: ArrQuality): { resolution: Resolution; source: Source } | null {
	const modifier = quality.modifier?.toLowerCase() ?? 'none';
	const source = SOURCES[quality.source.toLowerCase()];
	if (!source || modifier === 'brdisk' || modifier === 'rawhd') return null;
	return {
		// DVDs have no resolution in Radarr.
		resolution: toResolution(quality.resolution) ?? '480p',
		source: modifier === 'remux' ? 'remux' : modifier === 'screener' ? 'screener' : source
	};
}

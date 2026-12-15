import {
	classifyHdr,
	extractAudioCodec,
	extractContainer,
	extractResolution,
	extractVideoCodec
} from '#lib/server/storage/reconciliation/matchers.js';

type QualityArg = Parameters<typeof extractResolution>[0];
type MediaInfoArg = Parameters<typeof extractResolution>[1];

/** Technical attributes of one movie or episode file, as the explorer labels them. */
export type FileQuality = {
	resolution: string | null;
	videoCodec: string | null;
	hdrFormat: string | null;
	audioCodec: string | null;
	containerFormat: string | null;
};

export type TechnicalFilters = {
	resolution: string;
	videoCodec: string;
	hdrFormat: string;
	audioCodec: string;
	container: string;
};

const FILTER_FIELDS: ReadonlyArray<[keyof TechnicalFilters, keyof FileQuality]> = [
	['resolution', 'resolution'],
	['videoCodec', 'videoCodec'],
	['hdrFormat', 'hdrFormat'],
	['audioCodec', 'audioCodec'],
	['container', 'containerFormat']
];

export function describeFile(quality: unknown, mediaInfo: unknown): FileQuality {
	const q = quality as QualityArg;
	const m = mediaInfo as MediaInfoArg;
	return {
		resolution: extractResolution(q, m),
		videoCodec: extractVideoCodec(q, m),
		hdrFormat: classifyHdr(q, m),
		audioCodec: extractAudioCodec(m),
		containerFormat: extractContainer(m)
	};
}

export function hasTechnicalFilter(filters: TechnicalFilters): boolean {
	return FILTER_FIELDS.some(([key]) => filters[key] !== 'all');
}

/** Whether one file satisfies every active technical filter at once. */
export function fileMatches(file: FileQuality, filters: TechnicalFilters): boolean {
	return FILTER_FIELDS.every(
		([filterKey, fileKey]) => filters[filterKey] === 'all' || file[fileKey] === filters[filterKey]
	);
}

/**
 * The file a title is shown and filtered by. With no technical filter active
 * it is the title's representative file (`fallback`). With filters active it
 * is the first file that matches all of them together - so a show with one
 * 480p episode, or a movie whose second version is 480p, matches `480p` and
 * its badges describe that file - or null when no single file matches.
 */
export function pickDisplayedFile(
	files: FileQuality[],
	fallback: FileQuality | null,
	filters: TechnicalFilters
): FileQuality | null {
	if (!hasTechnicalFilter(filters)) return fallback;
	const match = files.find((file) => fileMatches(file, filters));
	return match ?? null;
}

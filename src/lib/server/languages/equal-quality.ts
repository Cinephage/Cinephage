/**
 * What "equal quality" means for a release that is taken only because of its
 * audio language.
 *
 * The quality profile decides what a release is worth, but it need not look at
 * everything: size and audio channels are scored by none, the source not by
 * all. So these floors do not depend on the profile. Every one of them has to
 * be known on both sides; what is not known is not taken for equal.
 */

import { buildExistingAttrs, type ExistingFileRecord } from '#lib/server/scoring/utils.js';
import { parseRelease } from '#lib/server/scoring/scorer.js';
import type { ReleaseAttributes } from '#lib/server/scoring/types.js';
import {
	hdrFormatsFromLabel,
	RESOLUTION_ORDER,
	type HdrFormat,
	type Source
} from '#lib/server/indexers/parser/types.js';
import { EDITION_PATTERNS } from '#lib/server/indexers/parser/patterns/edition.js';
import type { StreamInventory } from '#lib/types/playback.js';

/**
 * Sources a release may have, best first. Those left out (cam, telesync,
 * telecine, screener, unknown) never replace a file. Not `SOURCE_ORDER`: it
 * puts HDRip, a re-encode, above WEB-DL.
 */
const SOURCE_TIER: Partial<Record<Source, number>> = {
	remux: 6,
	bluray: 5,
	webdl: 4,
	webrip: 3,
	hdrip: 3,
	hdtv: 2,
	dvd: 1
};

/**
 * Smallest share of the size of the existing file. Another codec or a dropped
 * track explains a smaller file, but hardly one of less than half the size.
 */
const MIN_SIZE_SHARE = 0.5;

/** Audio recorded in a cinema or taken from a phone line: "German.LD", "AC3MD", "Line.Dubbed". */
const RECORDED_DUB =
	/\b(?:[a-z0-9]*(?:ac3d?|aac|dts|dl|ddp?\d\d)|hq)?(?:ld|md|line|mic)(?:d|dub|dubbed)?\b/gi;

/** The parser only knows "3D"; the frame packing alone says the same. */
const STEREO = /3d\b|\bh?[ ._-]?sbs\b|\b(?:half|full|h)[ ._-]?(?:ou|sbs|tab)\b/i;

/** As the built-in format, which only counts if the quality profile scores it. */
const UPSCALED = /\bup[ ._-]?scale|\bre[ ._-]?grade|\baius\b|\bai[ ._-]?enhanced/i;

export interface FileFacts {
	attributes: ReleaseAttributes;
	/** Channels of the best audio track, undefined when a track does not tell. */
	channels: number | undefined;
	hdr: HdrFormat[];
	/** Cut and 3D, see `versionOf`. */
	version: string;
	upscaled: boolean;
	sizePerEpisode: number | undefined;
}

export interface CandidateRelease {
	title: string;
	size?: number | null;
}

export function getFileFacts(
	file: ExistingFileRecord & {
		size?: number | null;
		episodeIds?: string[] | null;
		edition?: string | null;
		mediaInfo?: { videoHdrFormat?: string; streams?: StreamInventory } | null;
	}
): FileFacts {
	const attributes = buildExistingAttrs(file) ?? parseRelease(file.sceneName || file.relativePath);
	const channels = (file.mediaInfo?.streams?.audio ?? []).map((track) => track.channels ?? 0);
	return {
		attributes,
		channels: channels.length > 0 && !channels.includes(0) ? Math.max(...channels) : undefined,
		hdr: [...hdrFormatsOf(attributes), ...hdrFormatsFromLabel(file.mediaInfo?.videoHdrFormat)],
		version: versionOf(`${attributes.title} ${file.edition ?? ''}`),
		upscaled: UPSCALED.test(attributes.title),
		sizePerEpisode: file.size ? file.size / Math.max(1, file.episodeIds?.length ?? 1) : undefined
	};
}

/**
 * A bare "WEB" is an untouched WEB-DL by the scene rules, but parsed as WEBRip.
 * Read as such on both sides, so that a WEBRip never replaces it.
 */
function sourceTier({ title, source, isRemux }: ReleaseAttributes): number | undefined {
	if (isRemux) return SOURCE_TIER.remux;
	return SOURCE_TIER[source === 'webrip' && !/web[ ._-]?rip/i.test(title) ? 'webdl' : source];
}

/** The parser reads "DV.HDR" as Dolby Vision alone. */
function hdrFormatsOf({ title, hdrFormats }: ReleaseAttributes): HdrFormat[] {
	return /\bhdr\b/i.test(title) ? [...hdrFormats, 'hdr'] : hdrFormats;
}

/**
 * Every edition a name mentions, and 3D. Another cut is another film, longer or
 * shorter, so neither replaces the other. The parser stops at the first one.
 */
function versionOf(name: string): string {
	const editions = EDITION_PATTERNS.filter(({ pattern }) => pattern.test(name));
	return [...editions.map(({ edition }) => edition), ...(STEREO.test(name) ? ['3D'] : [])].join();
}

/** HDR10+ plays as HDR10, and a bare "HDR" or "PQ" stands for HDR10. */
function hdrLayers(formats: HdrFormat[]): Set<HdrFormat> {
	const layers = new Set<HdrFormat>();
	for (const format of formats) {
		if (format === 'sdr') continue;
		layers.add(format === 'hdr' || format === 'pq' ? 'hdr10' : format);
		if (format === 'hdr10+') layers.add('hdr10');
	}
	return layers;
}

/** "5.1" stands for six channels. The parser does not know the short form "DD51". */
function channelCount({ title, audioChannels }: ReleaseAttributes): number | undefined {
	const short = /\b(?:ddp?a?|e?ac3|aac|dts)([257])([01])\b/i.exec(title);
	const parts = short ? [short[1], short[2]] : audioChannels.split('.');
	return Number(parts[0]) + Number(parts[1]) || undefined;
}

function hasRecordedDub(title: string, itemNames: string[]): boolean {
	const words = (text: string) => text.replace(/[^\p{L}\p{N}]+/gu, ' ').toLowerCase();
	const names = itemNames.flatMap((name) => words(name).match(RECORDED_DUB) ?? []);
	return (words(title).match(RECORDED_DUB) ?? []).some((tag) => !names.includes(tag));
}

/**
 * Whether a release is the same cut as the file, at least as good in
 * resolution, source, HDR, audio channels and size, no upscale unless the file
 * is one, and has no dub that was recorded.
 *
 * @param episodeCount - how many episodes share the size of the release
 */
export function isEqualQuality(
	file: FileFacts,
	release: CandidateRelease,
	itemNames: string[],
	episodeCount: number
): boolean {
	const candidate = parseRelease(release.title);

	const fileResolution = RESOLUTION_ORDER[file.attributes.resolution] ?? 0;
	if (fileResolution === 0 || RESOLUTION_ORDER[candidate.resolution] < fileResolution) return false;

	const fileTier = sourceTier(file.attributes);
	const candidateTier = sourceTier(candidate);
	if (!fileTier || !candidateTier || candidateTier < fileTier) return false;

	if (versionOf(release.title) !== file.version) return false;
	if (UPSCALED.test(release.title) && !file.upscaled) return false;

	const candidateLayers = hdrLayers(hdrFormatsOf(candidate));
	if ([...hdrLayers(file.hdr)].some((layer) => !candidateLayers.has(layer))) return false;

	const candidateChannels = channelCount(candidate);
	if (!file.channels || !candidateChannels || candidateChannels < file.channels) return false;

	if (!file.sizePerEpisode || !release.size) return false;
	if (release.size / episodeCount < file.sizePerEpisode * MIN_SIZE_SHARE) return false;

	return !hasRecordedDub(release.title, itemNames);
}

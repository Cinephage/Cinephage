/**
 * Release matching between a video file on disk and a subtitle result.
 *
 * Subtitles are timed against one specific encode. A subtitle made for a
 * different cut (theatrical vs extended/unrated) can't be fixed by a constant
 * offset sync, and one made for a different source (WEB vs BluRay) often has
 * different intro/logo timing. These helpers turn a release name into the
 * few facts that decide whether a subtitle will line up: source family,
 * release group and cut.
 */

import { titleWords } from '#lib/utils/title-words.js';
import { extractSource } from '#lib/server/indexers/parser/patterns/source.js';
import { extractReleaseGroup } from '#lib/server/indexers/parser/patterns/releaseGroup.js';

/** Coarse source family: subtitles made for the same family usually line up. */
export type SourceFamily = 'bluray' | 'web' | 'hdtv' | 'dvd';

/**
 * Cut of the film. Only editions that change runtime are tracked; IMAX,
 * remastered, open matte and similar keep the theatrical timing.
 */
export type CutKey = 'theatrical' | 'extended' | 'directors-cut' | 'final-cut';

/** What we know about the release a video file (or subtitle) was made from. */
export interface ReleaseFacts {
	releaseName?: string;
	releaseGroup?: string;
	source?: SourceFamily;
	/** Undefined when the name carries no edition tag (usually theatrical). */
	cut?: CutKey;
}

const CUT_PATTERNS: Array<{ pattern: RegExp; cut: CutKey }> = [
	{ pattern: /\bdirector'?s?[\s._-]?cut\b/i, cut: 'directors-cut' },
	{ pattern: /\bfinal[\s._-]?cut\b/i, cut: 'final-cut' },
	{ pattern: /\bextended\b/i, cut: 'extended' },
	{ pattern: /\bunrated\b/i, cut: 'extended' },
	{ pattern: /\buncut\b/i, cut: 'extended' },
	{ pattern: /\bsuper[\s._-]?sized\b/i, cut: 'extended' },
	{ pattern: /\bultimate[\s._-]?(?:cut|edition)\b/i, cut: 'extended' },
	{ pattern: /\btheatrical\b/i, cut: 'theatrical' }
];

/** Map any source spelling (parser enum, quality JSON, free text) to a family. */
export function toSourceFamily(source: string | null | undefined): SourceFamily | undefined {
	if (!source) return undefined;
	const s = source.toLowerCase().replace(/[\s._-]/g, '');
	if (s === 'unknown' || s === '') return undefined;
	if (s.includes('remux') || s.includes('bluray') || s.includes('bdrip') || s.includes('brrip'))
		return 'bluray';
	if (s === 'bd' || s.startsWith('uhdbd')) return 'bluray';
	if (s.includes('web')) return 'web';
	if (s.includes('hdtv') || s.includes('pdtv') || s.includes('dvb')) return 'hdtv';
	if (s.includes('dvd')) return 'dvd';
	return undefined;
}

export function detectCut(name: string | null | undefined): CutKey | undefined {
	if (!name) return undefined;
	for (const { pattern, cut } of CUT_PATTERNS) {
		if (pattern.test(name)) return cut;
	}
	return undefined;
}

/** Parse a release name (scene name, file name or subtitle release) into facts. */
export function parseReleaseFacts(name: string | null | undefined): ReleaseFacts {
	if (!name) return {};
	const src = extractSource(name);
	const group = extractReleaseGroup(name);
	return {
		releaseName: name,
		releaseGroup: group?.group,
		source: toSourceFamily(src?.source),
		cut: detectCut(name)
	};
}

/**
 * Build the facts for a library video file. Stored fields win over parsing
 * because the scene name is often lost when the file is renamed on import.
 */
export function videoReleaseFacts(file: {
	relativePath: string;
	sceneName?: string | null;
	releaseGroup?: string | null;
	quality?: { source?: string } | null;
}): ReleaseFacts {
	const fileName = file.relativePath.split(/[\\/]/).pop() ?? file.relativePath;
	const fromScene = parseReleaseFacts(file.sceneName);
	const fromFile = parseReleaseFacts(fileName);
	return {
		releaseName: file.sceneName || fileName,
		releaseGroup: file.releaseGroup || fromScene.releaseGroup || fromFile.releaseGroup,
		source: toSourceFamily(file.quality?.source) ?? fromScene.source ?? fromFile.source,
		cut: fromScene.cut ?? fromFile.cut
	};
}

function sameGroup(a?: string, b?: string): boolean | undefined {
	if (!a || !b) return undefined;
	const norm = (g: string) => titleWords(g).join('');
	return norm(a) === norm(b);
}

/** Outcome of comparing a subtitle's release against the video's. */
export interface ReleaseComparison {
	/** True/false when both sides name a group, undefined otherwise. */
	groupMatch?: boolean;
	/** True/false when both sides name a source, undefined otherwise. */
	sourceMatch?: boolean;
	/** True when the two releases are (or likely are) different cuts. */
	cutMismatch: boolean;
}

/**
 * Compare a subtitle release with the video release.
 *
 * A missing edition tag is read as theatrical, so a subtitle with no tag
 * against an "Extended" file counts as a cut mismatch, and so does the
 * reverse. Two different non-theatrical tags (director's cut vs extended)
 * are a mismatch too.
 */
export function compareReleases(video: ReleaseFacts, subtitle: ReleaseFacts): ReleaseComparison {
	const videoCut = video.cut ?? 'theatrical';
	const subCut = subtitle.cut ?? 'theatrical';
	return {
		groupMatch: sameGroup(video.releaseGroup, subtitle.releaseGroup),
		sourceMatch: video.source && subtitle.source ? video.source === subtitle.source : undefined,
		cutMismatch: Boolean(subtitle.releaseName) && videoCut !== subCut
	};
}

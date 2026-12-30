/**
 * Content-based subtitle format detection and ZIP entry selection.
 *
 * The format a provider *claims* (or derives from a filename) is not trusted:
 * downloads are sniffed from their bytes so a mislabelled sidecar never gets an
 * extension that contradicts its content. ZIP archives commonly bundle several
 * languages/releases; selection here is deterministic and documented instead of
 * "first entry with a subtitle extension".
 */

import { titleWords } from '#lib/utils/title-words.js';
import { basename, extname } from 'node:path';
import { canonicalizeLanguageTag, normalizeLanguageCode } from '#lib/shared/languages.js';
import type { SubtitleFormat } from './types';

/** File extensions treated as subtitle payloads. */
export const SUBTITLE_EXTENSIONS = ['.srt', '.ass', '.ssa', '.sub', '.vtt'] as const;

const SUBTITLE_EXTENSION_SET: ReadonlySet<string> = new Set(SUBTITLE_EXTENSIONS);

/**
 * ZIP local-file-header magic bytes. A provider may return a raw `.zip` with
 * an HTML/JSON error body prefixed, but genuine archives start with `PK`.
 */
export function isZipContent(content: Buffer): boolean {
	return content.length >= 2 && content[0] === 0x50 && content[1] === 0x4b;
}

/** True when `ext` (with or without dot, any case) is a subtitle extension. */
export function isSubtitleExtension(ext: string): boolean {
	const normalized = ext.toLowerCase();
	return SUBTITLE_EXTENSION_SET.has(normalized.startsWith('.') ? normalized : `.${normalized}`);
}

// A generous SRT/VTT timestamp line (`,` or `.` as the millisecond separator).
const TIMESTAMP_RE =
	/(\d{1,2}):(\d{2}):(\d{2})[,.](\d{3})\s*-->\s*(\d{1,2}):(\d{2}):(\d{2})[,.](\d{3})/;

// MicroDVD / .sub cue index: `{123}{456}Text`
const SUB_CUE_RE = /\{\d+\}\{\d+\}/;

/**
 * Sniff the real subtitle format from raw bytes.
 *
 * Rules, in order:
 * 1. UTF-8/UTF-16 BOM is stripped before matching.
 * 2. `WEBVTT` header -> `vtt`.
 * 3. `[Script Info]` / `[Events]` -> `ass`, unless `ScriptType: v4.00` (no `+`)
 *    marks it as the older `ssa`.
 * 4. MicroDVD `{n}{n}` cue indices -> `sub`.
 * 5. Any `HH:MM:SS,mmm --> HH:MM:SS,mmm` timestamp -> `srt`.
 * 6. Remaining `-->` timing arrows -> `vtt` (header-less VTT).
 * 7. Anything else -> `unknown` (callers must not invent an extension).
 */
export function detectSubtitleFormatFromContent(content: Buffer): SubtitleFormat {
	if (isZipContent(content)) return 'unknown';

	const text = decodeTextHead(content);
	if (!text) return 'unknown';

	const trimmed = text.trimStart();
	if (/^WEBVTT(\s|$)/i.test(trimmed)) return 'vtt';

	if (/\[Script Info\]/i.test(trimmed) || /\[Events\]/i.test(trimmed)) {
		if (/ScriptType:\s*v4\.00\+/i.test(trimmed)) return 'ass';
		if (/ScriptType:\s*v4\.00/i.test(trimmed)) return 'ssa';
		return 'ass';
	}

	if (SUB_CUE_RE.test(trimmed)) return 'sub';
	if (TIMESTAMP_RE.test(trimmed)) return 'srt';
	if (/--!?>/.test(trimmed)) return 'vtt';

	return 'unknown';
}

/**
 * Decode the head of a buffer as text, stripping a UTF-8/UTF-16 BOM. Returns an
 * empty string for content that is clearly binary (NUL byte before any text).
 */
function decodeTextHead(content: Buffer): string {
	const head = content.subarray(0, 64 * 1024);

	if (head.length >= 2 && head[0] === 0xff && head[1] === 0xfe) {
		return head.subarray(2).toString('utf16le');
	}
	if (head.length >= 2 && head[0] === 0xfe && head[1] === 0xff) {
		// Rare UTF-16BE; swap bytes so Node's utf16le decoder can read it.
		const swapped = Buffer.from(head.subarray(2));
		swapped.swap16();
		return swapped.toString('utf16le');
	}

	const bomStripped =
		head.length >= 3 && head[0] === 0xef && head[1] === 0xbb && head[2] === 0xbf
			? head.subarray(3)
			: head;

	// A NUL byte before any printable character indicates binary (e.g. VobSub).
	const nulIndex = bomStripped.indexOf(0);
	if (nulIndex !== -1 && nulIndex < 32) return '';

	return bomStripped.toString('utf-8');
}

/** Minimal shape of a ZIP entry needed for selection (AdmZip-compatible). */
export interface ZipEntryLike {
	entryName: string;
	isDirectory: boolean;
	getData(): Buffer;
}

/** What the download is trying to fetch, used to disambiguate archive entries. */
export interface ZipSelectionTarget {
	/** Canonical/normalized target language tag. */
	language: string;
	isForced?: boolean;
	isHearingImpaired?: boolean;
	/** Target video file name (episode release); used for episode/release matching. */
	videoFileName?: string | null;
	/** Provider release name, when known. */
	releaseName?: string | null;
	/** Provider-claimed subtitle file name, when known. */
	fileName?: string | null;
	/**
	 * Season of the target episode. With `episodes`, restricts season-pack
	 * archives to the entries of that episode. Falls back to the
	 * SxxEyy / NxNN marker of `videoFileName` when omitted.
	 */
	season?: number | null;
	/** Episode number(s) the target video file covers (several for multi-episode files). */
	episodes?: number[] | null;
}

/** A season/episode marker found in a file name. */
export interface EpisodeMarker {
	season: number;
	episodes: number[];
}

// S05E09, s5e9, S01E01-E02, S01E01E02, S01E01-02, S01.E01
const SXXEYY_RE = /(?<![a-z0-9])s(\d{1,2})[ ._-]?e(\d{1,3})((?:[ ._-]?(?:e|-)\d{1,3})*)(?![0-9])/gi;
// 5x09, 05x09 (season capped at two digits so resolutions like 1920x1080 never match)
const NXNN_RE = /(?<![a-z0-9])(\d{1,2})x(\d{2,3})(?![a-z0-9])/gi;

/** Every season/episode marker in a file name. */
export function parseEpisodeMarkers(name: string): EpisodeMarker[] {
	const markers: EpisodeMarker[] = [];
	for (const match of name.matchAll(SXXEYY_RE)) {
		const first = Number(match[2]);
		const extra = (match[3].match(/\d{1,3}/g) ?? []).map(Number);
		const episodes = [first];
		// `S01E01-03` is a range; `S01E01E02` / `S01E01-E02` lists episodes.
		const last = extra.at(-1);
		if (extra.length === 1 && last !== undefined && last > first && !/e/i.test(match[3])) {
			for (let n = first + 1; n <= last; n++) episodes.push(n);
		} else {
			episodes.push(...extra);
		}
		markers.push({ season: Number(match[1]), episodes });
	}
	for (const match of name.matchAll(NXNN_RE)) {
		markers.push({ season: Number(match[1]), episodes: [Number(match[2])] });
	}
	return markers;
}

// The number that starts where the entry names stop agreeing: at most three
// digits, ended by a separator or the end of the name (so `720p`, `x264` and
// years never count).
const PACK_NUMBER_RE = /^(\d{1,3})(?=$|[^a-z0-9])/i;
const PACK_EPISODE_WORD_RE = /(?:^|[^a-z])(?:e|ep|episode)$/i;

/**
 * Episode numbers of a pack whose entries carry no season marker but differ by
 * a number: `01 Title.srt` / `02 Title.srt`, `Episode 07.srt`,
 * `[Group] Show - 05_Track03.ass`, `Show.402.BluRay.srt`.
 *
 * The name part every entry shares is skipped (backing off any digits it ends
 * on, so `Show.410` / `Show.411` read 410 and 411, not 0 and 1), and the
 * number that follows is the episode. A three-digit number whose hundreds
 * digit is the target season, the same for every entry, is a combined
 * season-episode number (`402` is episode 2 of season 4).
 *
 * Returns one number per name, null where a name has none; every entry is
 * null when there are fewer than two names.
 */
export function parsePackEpisodeNumbers(
	names: readonly string[],
	season: number | null = null
): (number | null)[] {
	const stems = names.map((name) => basename(name, extname(name)));
	if (stems.length < 2) return stems.map(() => null);

	let prefix = stems.reduce((common, stem) => {
		let i = 0;
		while (i < common.length && i < stem.length && common[i] === stem[i]) i++;
		return common.slice(0, i);
	});
	prefix = prefix.replace(/\d+$/, '');
	// The number must start a token (`Show - 05`) or follow an episode word
	// (`E09`, `Ep08`); a number glued to another word (`x264`) is not an episode.
	if (/[a-z]$/i.test(prefix) && !PACK_EPISODE_WORD_RE.test(prefix)) {
		return stems.map(() => null);
	}

	const numbers = stems.map((stem) => {
		const match = stem.slice(prefix.length).match(PACK_NUMBER_RE);
		return match ? Number(match[1]) : null;
	});

	const combined =
		season !== null &&
		season > 0 &&
		numbers.every((n) => n !== null && n >= 100 && Math.floor(n / 100) === season);
	return combined ? numbers.map((n) => (n === null ? null : n % 100)) : numbers;
}

function episodeLabel(marker: EpisodeMarker): string {
	return `S${String(marker.season).padStart(2, '0')}E${marker.episodes
		.map((ep) => String(ep).padStart(2, '0'))
		.join('-E')}`;
}

/** Target season/episodes from explicit fields, else from the video file name. */
function resolveTargetEpisode(target: ZipSelectionTarget): EpisodeMarker | null {
	if (target.season != null && target.episodes && target.episodes.length > 0) {
		return { season: target.season, episodes: target.episodes };
	}
	if (!target.videoFileName) return null;
	const markers = parseEpisodeMarkers(basename(target.videoFileName));
	return markers[0] ?? null;
}

function markerMatches(marker: EpisodeMarker, wanted: EpisodeMarker): boolean {
	return (
		marker.season === wanted.season && marker.episodes.some((ep) => wanted.episodes.includes(ep))
	);
}

/** The archive holds no entry that is known to be the wanted episode's. */
export class EpisodeNotInArchiveError extends Error {
	override readonly name = 'EpisodeNotInArchiveError';
}

export interface ZipSelectionResult {
	entry: ZipEntryLike;
	/** Candidate entry names in deterministic order (for logging). */
	candidates: string[];
	/** True when more than one candidate shared the winning rank. */
	ambiguous: boolean;
}

/**
 * Choose the subtitle entry from a ZIP archive.
 *
 * Documented order:
 * 1. Season packs: when the target episode is known and entries carry
 *    SxxEyy / NxNN markers, keep only the target episode's entries; throw
 *    when none matches (see `filterByEpisode`).
 * 2. Single remaining candidate -> use it.
 * 3. Rank every candidate: exact language-tag match (weight 8) > preferred
 *    episode/release match (4) > forced-tag match when forced was requested (2)
 *    > HI-tag match when HI was requested (1).
 * 4. Unique highest rank wins.
 * 5. Ties are broken by entry name (`localeCompare`) so the choice is
 *    deterministic; the caller is told it was ambiguous and should log it.
 *
 * Throws when the archive contains no subtitle-extension entry at all, or no
 * entry for the target episode.
 */
export function selectSubtitleZipEntry(
	entries: ZipEntryLike[],
	target: ZipSelectionTarget
): ZipSelectionResult {
	const candidates = entries.filter(
		(entry) => !entry.isDirectory && isSubtitleExtension(extname(entry.entryName))
	);

	if (candidates.length === 0) {
		throw new Error('No subtitle file found in zip archive');
	}

	const allSorted = [...candidates].sort((a, b) => a.entryName.localeCompare(b.entryName));
	const candidateNames = allSorted.map((entry) => entry.entryName);
	const wanted = resolveTargetEpisode(target);
	const { entries: sorted, identified } = filterByEpisode(allSorted, wanted);

	if (sorted.length === 1) {
		return { entry: sorted[0], candidates: candidateNames, ambiguous: false };
	}

	const targetLanguage = normalizeZipLanguage(target.language);
	const targetStem = stemKey(target.videoFileName ?? target.releaseName ?? target.fileName);

	const ranked = sorted.map((entry) => ({
		entry,
		rank: rankEntry(entry.entryName, target, targetLanguage, targetStem)
	}));
	const bestRank = Math.max(...ranked.map((item) => item.rank));
	const winners = ranked.filter((item) => item.rank === bestRank);

	// For a known episode, a tie between entries named as different episodes is a
	// guess: refuse rather than hand back the alphabetically first one (episode 1
	// of a pack). Entries that are the same name up to a language or variant tag
	// (`English.srt` / `English (SDH).srt`) are one episode and keep the
	// deterministic pick.
	if (wanted && !identified && winners.length > 1) {
		const identities = new Set(winners.map((item) => variantKey(item.entry.entryName)));
		if (identities.size > 1) {
			throw new EpisodeNotInArchiveError(
				`Subtitle zip archive does not identify an entry for ${episodeLabel(wanted)}`
			);
		}
	}

	return {
		entry: winners[0].entry,
		candidates: candidateNames,
		ambiguous: winners.length > 1
	};
}

/**
 * Season packs: keep only entries whose SxxEyy / NxNN marker names the target
 * episode. Packs without season markers whose entries are all numbered
 * (`01 Title.srt`, `Show - 02.srt`, `Show.402.srt`) are filtered on that number
 * (see `parsePackEpisodeNumbers`). When the pack
 * does not hold the target episode it is refused rather than handing back
 * another episode's dialogue.
 *
 * `identified` is true when the remaining entries are known to be the target
 * episode's; false when nothing in the names ties entries to an episode, or
 * the target episode is unknown, and the candidates pass through unchanged.
 */
function filterByEpisode<T extends ZipEntryLike>(
	sorted: T[],
	wanted: EpisodeMarker | null
): { entries: T[]; identified: boolean } {
	if (!wanted) return { entries: sorted, identified: false };

	const withMarkers = sorted.map((entry) => ({
		entry,
		// File name only: a pack folder such as `Show.S01E01-E10/` must not tag every entry.
		markers: parseEpisodeMarkers(basename(entry.entryName))
	}));

	let matching: T[];
	if (withMarkers.some((item) => item.markers.length > 0)) {
		matching = withMarkers
			.filter((item) => item.markers.some((marker) => markerMatches(marker, wanted)))
			.map((item) => item.entry);
	} else {
		// Every entry numbered, with at least two different numbers: an episode
		// pack of one season, taken to be the target's.
		const episodes = parsePackEpisodeNumbers(
			sorted.map((entry) => basename(entry.entryName)),
			wanted.season
		);
		const numbered = sorted.map((entry, i) => ({ entry, episode: episodes[i] }));
		const numbers = new Set(numbered.map((item) => item.episode));
		if (numbers.has(null) || numbers.size < 2) return { entries: sorted, identified: false };
		matching = numbered
			.filter((item) => item.episode !== null && wanted.episodes.includes(item.episode))
			.map((item) => item.entry);
	}

	if (matching.length === 0) {
		throw new EpisodeNotInArchiveError(
			`Subtitle zip archive has no entry for ${episodeLabel(wanted)}`
		);
	}
	return { entries: matching, identified: true };
}

/** Normalize a target language for token comparison ('' when unusable). */
function normalizeZipLanguage(language: string): string {
	const normalized = normalizeLanguageCode(language);
	if (normalized && normalized !== 'und') return normalized;
	return canonicalizeLanguageTag(language);
}

/** Split a file name into lower-case alphanumeric tokens. */
function tokens(value: string): string[] {
	return value
		.toLowerCase()
		.split(/[^a-z0-9]+/)
		.filter(Boolean);
}

/** True when the entry name carries a token canonicalizing to `targetLanguage`. */
function hasLanguageToken(entryName: string, targetLanguage: string): boolean {
	if (!targetLanguage) return false;
	const entryTokens = tokens(entryName);
	for (const token of entryTokens) {
		const canonical = canonicalizeLanguageTag(token) || normalizeLanguageCode(token);
		if (canonical && canonical.toLowerCase() === targetLanguage.toLowerCase()) return true;
	}
	// Region variants can span two tokens (`pt-BR` -> `pt` + `br`).
	for (let i = 0; i < entryTokens.length - 1; i++) {
		const combined = `${entryTokens[i]}-${entryTokens[i + 1]}`;
		const canonical = canonicalizeLanguageTag(combined);
		if (canonical && canonical.toLowerCase() === targetLanguage.toLowerCase()) return true;
	}
	return false;
}

function hasFlagToken(entryName: string, flags: string[]): boolean {
	const entryTokens = tokens(entryName);
	return flags.some((flag) => entryTokens.includes(flag));
}

/** Tokens that name a variant of one episode rather than a different episode. */
export const VARIANT_FLAG_TOKENS = new Set([
	'forced',
	'force',
	'hi',
	'sdh',
	'cc',
	'default',
	'hearingimpaired'
]);

/**
 * Entry identity with its language and variant tags removed: `English (SDH).srt`
 * and `English.srt` share a key, `Show Pilot.srt` and `Show Finale.srt` do not.
 */
function variantKey(entryName: string): string {
	const stem = basename(entryName, extname(entryName));
	return titleWords(stem)
		.filter((token) => !VARIANT_FLAG_TOKENS.has(token) && !canonicalizeLanguageTag(token))
		.join('');
}

/** Separator-insensitive key used for release/episode stem comparison. */
function stemKey(value: string | null | undefined): string {
	if (!value) return '';
	const base = basename(value, extname(value));
	return titleWords(base).join('');
}

/**
 * Release key for an archive entry: strips the trailing language/flag suffix
 * chain (`.en`, `.en.hi`, `.forced`, ...) before comparison so
 * `Show.S01E02.en.srt` matches the video stem `Show.S01E02`.
 */
function entryStemKey(entryName: string): string {
	let base = basename(entryName, extname(entryName));
	base = base.replace(/(\.[a-z]{2,3}(?:-[a-z]{2,4})?)+$/i, '');
	base = base.replace(/\.(forced|force|hi|sdh|cc|default)$/i, '');
	return titleWords(base).join('');
}

function isReleaseMatch(entryName: string, targetStem: string): boolean {
	if (!targetStem) return false;
	const entryKey = entryStemKey(entryName);
	if (!entryKey) return false;
	if (entryKey === targetStem) return true;
	if (targetStem.length >= 8 && entryKey.includes(targetStem)) return true;
	if (entryKey.length >= 8 && targetStem.includes(entryKey)) return true;
	return false;
}

function rankEntry(
	entryName: string,
	target: ZipSelectionTarget,
	targetLanguage: string,
	targetStem: string
): number {
	let rank = 0;
	if (hasLanguageToken(entryName, targetLanguage)) rank += 8;
	if (isReleaseMatch(entryName, targetStem)) rank += 4;
	if (target.isForced && hasFlagToken(entryName, ['forced', 'force'])) rank += 2;
	if (target.isHearingImpaired && hasFlagToken(entryName, ['hi', 'sdh', 'cc', 'hearingimpaired']))
		rank += 1;
	return rank;
}

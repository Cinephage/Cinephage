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
 *
 * The same evidence also judges the release a file came from:
 * `findMislabelledAudio` tells when its title promised a wanted language that
 * the probe proves missing. And it guards the library: `findLostAudio` tells
 * whether replacing a file would cost a wanted language, `closesAudioGap`
 * whether a release promises one that the file lacks.
 */

import { db } from '#lib/server/db/index.js';
import {
	alternateTitles,
	blocklist,
	downloadHistory,
	episodeFiles,
	episodes,
	movieFiles,
	movies,
	series
} from '#lib/server/db/schema.js';
import { and, eq, inArray, isNull, ne, or } from 'drizzle-orm';
import {
	extractAudioLanguages,
	extractLanguages
} from '#lib/server/indexers/parser/patterns/language.js';
import {
	languageMatches,
	originalLanguageCounts,
	rankLanguageEvidenceSet,
	type EffectiveAudioPreference
} from './audio-preference';
import { resolveAudioPreferenceForItem } from './audio-preference-resolver';
import { createChildLogger } from '#lib/logging/index.js';
import { isSameReleaseTitle } from '#lib/server/scoring/scorer.js';
import {
	getFileFacts,
	isEqualQuality,
	type CandidateRelease,
	type FileFacts
} from './equal-quality';
import { extractReleaseGroup } from '#lib/server/indexers/parser/patterns/releaseGroup.js';
import { isValidLanguageCode, normalizeLanguageCode } from '#lib/shared/languages.js';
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

export type ProbedMediaInfo = Parameters<typeof probedAudioTrackLanguages>[0];

export interface DisprovedAudioClaim {
	/** Wanted languages the release title promises and no file contains. */
	claimed: string[];
	/** What the files contain instead. */
	probed: string[];
}

/**
 * Words that announce subtitles. Anywhere in the title they leave open whether
 * a language tag names audio or subtitles ("German.Subbed", "VOSTFR",
 * "German.PGS"). A real claim next to one ("German.DL.Forced.Subs"), or a film
 * whose name contains one ("Submarine"), only means a claim that is missed. The
 * list is wider than the parser's for ranking, where a missed tag costs more.
 * ASS is left out because of names like "Kick-Ass", and SSA, SUP and FRC because
 * they are short enough to mean something else.
 * Matched against a title without accents and with spaces for dots.
 */
const SUBTITLE_WORD = new RegExp(
	[
		String.raw`\bsub[a-z]*`, // Subs, Subbed, Subtitulado, SUBFRENCH
		String.raw`\b[a-z]+sub(?:s|bed)?\b`, // GerSub, MultiSubs, HardSubbed
		String.raw`\btitles\b`,
		String.raw`\bvo ?st[a-z]*`, // VOST, VOSTFR, VO.ST.FR
		String.raw`\bvose\b`, // Spanish: original version with subtitles
		String.raw`\bst ?(?:fr|fre|french|en|eng|english)\b`, // ST.FR, STFR
		String.raw`\bsous ?-?titr`,
		String.raw`\bsottotitol`,
		String.raw`\blegenda(?:s|d[oa]s?)?\b`,
		String.raw`\b(?:unter|onder)titel`,
		String.raw`\bom[ed]?u\b`, // German: original version with subtitles
		String.raw`\bnapisy\b`,
		String.raw`\b(?:(?:pgs|srt)s?|idx|textst|sdh|cc|forced|hc(?:rip)?|st|ut)\b`, // formats and kinds of subtitles
		String.raw`\bcaption(?:s|ed)?\b`,
		String.raw`\b(?:hard|soft) ?-?coded?\b`,
		String.raw`\btitulky\b`,
		'субтитр',
		'字幕'
	].join('|'),
	'i'
);

/** The title without the release group: "-DAN" is a group, not a Danish tag. */
function withoutReleaseGroup(title: string): string {
	// A trailing "[rartv]" would be taken for the group and hide the real one.
	const groups = [title, title.replace(/(?:\s*\[[^\]]*\])+$/, '')].map(
		(variant) => extractReleaseGroup(variant)?.group
	);
	let result = title;
	for (const group of new Set(groups)) {
		const index = group ? result.toLowerCase().lastIndexOf(group.toLowerCase()) : -1;
		if (group && index >= 0) {
			result = `${result.slice(0, index)} ${result.slice(index + group.length)}`;
		}
	}
	return result;
}

/**
 * Wanted languages that a release title explicitly claims as audio. The
 * result can get a release blocklisted, so every doubt is resolved in favour
 * of the release: "multi" and "original" name no language, a title with a
 * subtitle word claims nothing, and neither the release group nor a word of
 * the item's own names ("The Italian Job") is read as a tag.
 */
function claimedAudioLanguages(
	preference: EffectiveAudioPreference,
	releaseTitle: string,
	itemNames: string[]
): string[] {
	const title = releaseTitle.replace(/[._]/g, ' ').replace(/\s+/g, ' ').trim();
	if (SUBTITLE_WORD.test(title.normalize('NFD').replace(/\p{M}/gu, ''))) return [];
	return taggedLanguages(preference, title, itemNames, extractAudioLanguages);
}

/** Wanted languages among the tags of a title, whether they mean audio or subtitles. */
function taggedLanguages(
	preference: EffectiveAudioPreference,
	title: string,
	itemNames: string[],
	readTags = extractLanguages
): string[] {
	const wanted =
		preference.languages.length > 0
			? preference.languages
			: originalLanguageCounts(preference)
				? [preference.originalLanguage!]
				: [];
	const tags = readTags(withoutReleaseGroup(title)).languages;
	const nameWords = itemNames.flatMap((name) => extractLanguages(name).languages);
	return wanted.filter(
		(language) =>
			tags.some((tag) => languageMatches(tag, language)) &&
			!nameWords.some((word) => languageMatches(word, language))
	);
}

/**
 * The audio languages of a file when the probe settles them for every track,
 * otherwise null. Stricter than the shortfall flag, because the result can ban
 * a release: besides an untagged track, a tag that names no specific language
 * (`mul`, `mis`, `zxx`, `qaa`) or none that the language table knows may stand
 * for the wanted one. So may a track that only the per-track inventory would
 * show, which a probed `.strm` target does not have. Serbo-Croatian (`sh`,
 * `hbs`) can be Serbian, Croatian or Bosnian; the table reads it as Serbian.
 */
function provenAudioLanguages(mediaInfo: ProbedMediaInfo): string[] | null {
	const inventory = mediaInfo?.streams;
	if (!inventory || inventory.approximate) return null;
	const tracks = probedAudioTrackLanguages(mediaInfo);
	const known = tracks.filter(namesOneLanguage);
	return known.length > 0 && known.length === tracks.length ? known : null;
}

/** Whether a file was probed, whatever the probe found. */
export function wasProbed(mediaInfo: ProbedMediaInfo): boolean {
	return Boolean(mediaInfo?.streams || mediaInfo?.audioLanguages);
}

function namesOneLanguage(tag: string | undefined): tag is string {
	return usable(tag) && isValidLanguageCode(tag) && !/^(?:sh|hbs)\b/i.test(tag.trim());
}

/**
 * The audio languages of a file for the comparison of scores. `complete` is
 * false when it may have others: it was not probed, or a track does not tell.
 * As for the shortfall flag, a file without an inventory is judged on the
 * summary.
 */
export function knownAudioLanguages(mediaInfo: ProbedMediaInfo): {
	languages: string[];
	complete: boolean;
} {
	const tracks = probedAudioTrackLanguages(mediaInfo);
	const known = tracks.filter(namesOneLanguage);
	return {
		languages: [...new Set(known.map(normalizeLanguageCode))],
		complete: known.length > 0 && known.length === tracks.length
	};
}

/**
 * Whether the preference puts a language in front of everything in `others`,
 * by the ranking that also orders search results.
 */
function ranksBetter(
	language: string,
	others: string[],
	preference: EffectiveAudioPreference
): boolean {
	const rank = rankLanguageEvidenceSet([language], preference);
	const best = rankLanguageEvidenceSet(others, preference);
	return (
		rank.bucket < best.bucket ||
		(rank.bucket === best.bucket && rank.preferenceIndex < best.preferenceIndex)
	);
}

/**
 * Whether the probed files prove that the release title lied about its audio.
 *
 * `files` are the imported files of one release. A claim is disproved when
 * every one of them is proven to miss the claimed language, and that language
 * ranks better than anything they have instead: with "German, English" a
 * release that claims German and brings English was picked for a claim it does
 * not keep, while one that claims English and brings German is even better than
 * promised. With "require all" every listed language counts. One file with the
 * language, or whose audio is not settled, is enough to leave the release alone.
 */
export function findDisprovedAudioClaim(
	preference: EffectiveAudioPreference,
	releaseTitle: string,
	itemNames: string[],
	files: ProbedMediaInfo[]
): DisprovedAudioClaim | null {
	// Only an explicit language list can disprove a title's claim. Without one
	// a release claiming the item's original language is not evidence enough
	// to ban it: FFmpeg labels an untagged track as eng, so a correct release
	// could be blocklisted.
	if (preference.languages.length === 0) return null;

	const probed = new Set<string>();
	for (const file of files) {
		const languages = provenAudioLanguages(file);
		if (!languages) return null;
		for (const language of languages) probed.add(language);
	}
	if (probed.size === 0) return null;

	const claimed = claimedAudioLanguages(preference, releaseTitle, itemNames).filter(
		(language) =>
			![...probed].some((tag) => languageMatches(tag, language)) &&
			(preference.requireAll === true || ranksBetter(language, [...probed], preference))
	);
	return claimed.length > 0 ? { claimed, probed: [...probed] } : null;
}

export interface AudioLoss {
	/** Listed languages of the existing file that the new file does not make up for. */
	lost: string[];
	/** What the new file contains instead. Empty if a track does not tell. */
	incoming: string[];
	/** Languages the release was taken for that the new file is not proven to have. */
	unproven?: string[];
}

/**
 * Listed languages that would be lost if `incoming` took the place of
 * `existing`, or null.
 *
 * The list is ordered, so a file costs something as soon as the existing one
 * has a language that ranks better than every listed language of the new one:
 * with "German, English" an English file does not replace a German one, but a
 * German file replaces an English one. The ranking is that of the release
 * search, the original language included. With "require all" each listed
 * language counts for itself.
 *
 * Both sides have to be proven: the new file by the strict rule that can also
 * ban a release (`provenAudioLanguages`), the existing one by a track whose
 * tag names the language. Other tracks of the existing file do not matter, a
 * track without a tag takes nothing away from it.
 *
 * Only an explicit list counts. "Prefer original" without one is also what
 * applies when no language profile was ever set up.
 */
export function findAudioLoss(
	preference: EffectiveAudioPreference,
	existing: ProbedMediaInfo,
	incoming: ProbedMediaInfo
): AudioLoss | null {
	if (preference.languages.length === 0) return null;

	const incomingLanguages = provenAudioLanguages(incoming);
	if (!incomingLanguages) return null;
	const existingLanguages = probedAudioTrackLanguages(existing).filter(
		(tag): tag is string => usable(tag) && isValidLanguageCode(tag)
	);

	const has = (tags: string[], language: string) =>
		tags.some((tag) => languageMatches(tag, language));
	const lost = preference.languages.filter(
		(language) =>
			has(existingLanguages, language) &&
			!has(incomingLanguages, language) &&
			(preference.requireAll === true || ranksBetter(language, incomingLanguages, preference))
	);
	return lost.length > 0 ? { lost, incoming: [...new Set(incomingLanguages)] } : null;
}

/**
 * `findAudioLoss` against every library file that an import would replace.
 * One file that would be a loss is enough. Never throws: a failed lookup is
 * no evidence, so the import goes on as if there were no preference.
 *
 * `probe` is called for a file that has no probe result yet, but only if the
 * new file could cost a listed language at all. It must not throw. A file whose
 * audio stays unknown is not protected; for an automatic grab that is logged.
 *
 * `takenFor` are the languages without which the release would not have been
 * taken (`languagesTakenFor`). The guard above compares listed languages only: a
 * file without any has nothing to lose there. So the new file has to be proven
 * to have them, and unknown audio is no proof.
 */
export async function findLostAudio(input: {
	mediaType: 'movie' | 'series';
	itemId: string;
	isAutomatic: boolean;
	existing: Array<{
		id: string;
		mediaInfo: ProbedMediaInfo;
		probe?: () => Promise<{ mediaInfo: ProbedMediaInfo; reason?: string }>;
	}>;
	incoming: ProbedMediaInfo;
	takenFor?: string[];
}): Promise<AudioLoss | null> {
	const { mediaType, itemId, isAutomatic, existing, incoming, takenFor = [] } = input;
	if (existing.length === 0) return null;
	const proven = provenAudioLanguages(incoming) ?? [];
	const unproven = takenFor.filter(
		(language) => !proven.some((tag) => languageMatches(tag, language))
	);
	if (unproven.length > 0) return { lost: [], incoming: [...new Set(proven)], unproven };
	try {
		const preference = await resolveAudioPreferenceForItem(mediaType, itemId);
		if (preference.languages.length === 0) return null;

		const losses: AudioLoss[] = [];
		const unjudged: Array<{ fileId: string; reason: string }> = [];
		if (!provenAudioLanguages(incoming)) {
			const reason = 'the languages of the new file are unknown';
			for (const { id, mediaInfo } of existing) {
				const { languages, complete } = knownAudioLanguages(mediaInfo);
				const hasListed = preference.languages.some((language) =>
					languages.some((tag) => languageMatches(tag, language))
				);
				if (hasListed || !complete) unjudged.push({ fileId: id, reason });
			}
		} else if (
			// What a file with every listed language would lose, the worst case.
			findAudioLoss(preference, { audioLanguages: preference.languages }, incoming)
		) {
			for (const { id, mediaInfo, probe } of existing) {
				const file = wasProbed(mediaInfo) || !probe ? { mediaInfo } : await probe();
				const loss = findAudioLoss(preference, file.mediaInfo, incoming);
				if (loss) losses.push(loss);
				else if (!knownAudioLanguages(file.mediaInfo).complete) {
					const reason = file.reason ?? 'an audio track names no language';
					unjudged.push({ fileId: id, reason });
				}
			}
		}
		if (losses.length === 0) {
			if (isAutomatic && unjudged.length > 0) {
				logger.warn(
					{ mediaType, itemId, files: unjudged },
					'Import replaces a library file without knowing whether a wanted audio language is lost'
				);
			}
			return null;
		}
		return {
			lost: [...new Set(losses.flatMap((loss) => loss.lost))],
			incoming: losses[0].incoming
		};
	} catch (error) {
		logger.warn(
			{ mediaType, itemId, error: error instanceof Error ? error.message : String(error) },
			'Could not compare the audio of an import with the existing files'
		);
		return null;
	}
}

/** What a library file lacks, and what tells whether a release title offers it. */
export interface AudioGap {
	preference: EffectiveAudioPreference;
	/** Listed languages the file is proven to lack and that would be a gain. */
	missing: string[];
	/** Listed languages the file has. */
	present: string[];
	/** Names of the item, whose words are not read as language tags. */
	itemNames: string[];
	/** Titles that were tried for the item: they did not close the gap. */
	triedTitles: string[];
	/** What a release has to match, see `isEqualQuality`. */
	file: FileFacts;
}

/**
 * Listed languages that a file is proven to lack and that would be a gain, or
 * null. The mirror of `findAudioLoss`, with the same ranking and the same
 * demand for proof: a swap that closes a gap is never one the guard refuses.
 */
export function findAudioGap(
	preference: EffectiveAudioPreference,
	mediaInfo: ProbedMediaInfo
): Pick<AudioGap, 'missing' | 'present'> | null {
	if (preference.languages.length === 0) return null;
	const probed = provenAudioLanguages(mediaInfo);
	if (!probed) return null;

	const has = (language: string) => probed.some((tag) => languageMatches(tag, language));
	const missing = preference.languages.filter(
		(language) =>
			!has(language) &&
			(preference.requireAll === true || ranksBetter(language, probed, preference))
	);
	return missing.length > 0 ? { missing, present: preference.languages.filter(has) } : null;
}

/**
 * Whether a release title claims a language that the existing file lacks, and
 * the release is as good as the file in everything else (`isEqualQuality`).
 *
 * The claim is read like the one that the import checks against the probe, so
 * a release that gets in on a false claim is blocklisted there, for good. A
 * title that was tried for the item before had its chance.
 */
export function closesAudioGap(
	gap: AudioGap | undefined,
	release: CandidateRelease,
	episodeCount = 1
): boolean {
	if (!gap) return false;
	const { preference, missing, present, itemNames, triedTitles, file } = gap;
	const releaseTitle = release.title;
	const claimed = claimedAudioLanguages(preference, releaseTitle, itemNames);
	if (!claimed.some((language) => missing.includes(language))) return false;
	// With "require all" the guard refuses a file that loses a listed language.
	if (
		preference.requireAll === true &&
		!extractAudioLanguages(releaseTitle).languages.includes('multi') &&
		!present.every((language) => claimed.includes(language))
	) {
		return false;
	}
	return (
		!triedTitles.some((title) => isSameReleaseTitle(title, releaseTitle)) &&
		isEqualQuality(file, release, itemNames, episodeCount)
	);
}

/**
 * What the import has to prove for a release that closes the gap: the missing
 * language its title claims. Of several, the one that ranks best, for which it
 * was chosen; with "require all" each of them.
 */
export function languagesTakenFor(gap: AudioGap | undefined, releaseTitle: string): string[] {
	if (!gap) return [];
	const { preference, missing, itemNames } = gap;
	const claimed = claimedAudioLanguages(preference, releaseTitle, itemNames).filter((language) =>
		missing.includes(language)
	);
	if (preference.requireAll === true) return claimed;
	return claimed.filter((language) =>
		claimed.every((other) => other === language || !ranksBetter(other, [language], preference))
	);
}

/** Every name of an item whose words must not be read as language tags. */
async function loadItemNames(
	mediaType: 'movie' | 'series',
	itemId: string,
	episodeIds: string[]
): Promise<string[]> {
	const table = mediaType === 'movie' ? movies : series;
	const names = await db
		.select({ title: table.title, originalTitle: table.originalTitle })
		.from(table)
		.where(eq(table.id, itemId));
	const alternates = await db
		.select({ title: alternateTitles.title })
		.from(alternateTitles)
		.where(and(eq(alternateTitles.mediaType, mediaType), eq(alternateTitles.mediaId, itemId)));
	const episodeTitles =
		episodeIds.length > 0
			? await db
					.select({ title: episodes.title })
					.from(episodes)
					.where(inArray(episodes.id, episodeIds))
			: [];
	return [
		...names.flatMap((row) => [row.title, row.originalTitle]),
		...alternates.map((row) => row.title),
		...episodeTitles.map((row) => row.title)
	].filter((name): name is string => !!name);
}

/**
 * `findDisprovedAudioClaim` for the files of a release for a library item.
 * `listed` tells whether the profile lists audio languages, as opposed to the
 * original language that is also preferred without any profile.
 * Never throws: a failed lookup must not fail an import.
 */
export async function findMislabelledAudio(input: {
	mediaType: 'movie' | 'series';
	itemId: string;
	/** Episodes the files cover; their titles are not language evidence. */
	episodeIds?: string[];
	releaseTitle: string;
	files: ProbedMediaInfo[];
}): Promise<(DisprovedAudioClaim & { listed: boolean }) | null> {
	const { mediaType, itemId, episodeIds = [], releaseTitle, files } = input;
	try {
		const preference = await resolveAudioPreferenceForItem(mediaType, itemId);
		if (!findDisprovedAudioClaim(preference, releaseTitle, [], files)) return null;
		const itemNames = await loadItemNames(mediaType, itemId, episodeIds);
		const claim = findDisprovedAudioClaim(preference, releaseTitle, itemNames, files);
		return claim && { ...claim, listed: preference.languages.length > 0 };
	} catch (error) {
		logger.warn(
			{ mediaType, itemId, error: error instanceof Error ? error.message : String(error) },
			'Could not check the audio claim of an imported release'
		);
		return null;
	}
}

/**
 * Mark library files with what their probe found, for the comparison of an
 * upgrade candidate with the existing file.
 *
 * `audioGap` is set for a file that lacks a wanted language, unless its own
 * title names that language (`loadAudioGaps`). A file with unknown languages
 * has none.
 *
 * `probedAudioLanguages` is set for a file whose release title makes a
 * disproved audio claim (`buildExistingAttrs`).
 *
 * Same rule as for the blocklist, file by file. A shortfall alone is not
 * enough: if a title with a doubtful tag were overruled as well, two such
 * releases, neither of them blocklisted, would replace each other forever.
 *
 * Never throws: a failed lookup leaves the files to be judged by their titles.
 */
export async function markMislabelledFiles<
	T extends {
		sceneName?: string | null;
		relativePath: string;
		size?: number | null;
		mediaInfo?: ProbedMediaInfo;
		episodeIds?: string[] | null;
	}
>(
	mediaType: 'movie' | 'series',
	itemId: string,
	files: T[]
): Promise<Array<T & { probedAudioLanguages?: string[]; audioGap?: AudioGap }>> {
	try {
		if (files.length === 0) return files;
		const preference = await resolveAudioPreferenceForItem(mediaType, itemId);
		const gapOf = await loadAudioGaps(preference, mediaType, itemId, files);
		const disprovedClaim = (file: T, itemNames: string[]) =>
			findDisprovedAudioClaim(preference, file.sceneName || file.relativePath, itemNames, [
				file.mediaInfo
			]);

		const suspects = files.filter((file) => disprovedClaim(file, []));
		if (suspects.length === 0 && gapOf.size === 0) return files;
		const itemNames =
			suspects.length > 0
				? await loadItemNames(
						mediaType,
						itemId,
						suspects.flatMap((file) => file.episodeIds ?? [])
					)
				: [];
		return files.map((file) => {
			const claim = suspects.includes(file) ? disprovedClaim(file, itemNames) : null;
			return {
				...file,
				...(claim && { probedAudioLanguages: claim.probed }),
				audioGap: gapOf.get(file)
			};
		});
	} catch (error) {
		logger.warn(
			{ mediaType, itemId, error: error instanceof Error ? error.message : String(error) },
			'Could not check the audio claims of existing files'
		);
		return files;
	}
}

/**
 * The audio gap of each file that has one.
 *
 * None for a file whose own title names a missing language, in whatever sense:
 * "German.Eng.Subs" may well be German audio. Either the title
 * lied, and then it takes only two such releases to replace each other for as
 * long as nothing remembers the first one: the history is purged. Or the title
 * is right and the tags are not: FFmpeg reports `eng` for a Matroska track
 * that has no language element.
 */
async function loadAudioGaps<
	T extends {
		sceneName?: string | null;
		relativePath: string;
		size?: number | null;
		mediaInfo?: ProbedMediaInfo;
		episodeIds?: string[] | null;
	}
>(
	preference: EffectiveAudioPreference,
	mediaType: 'movie' | 'series',
	itemId: string,
	files: T[]
): Promise<Map<T, AudioGap>> {
	const gaps = files.flatMap((file) => {
		const gap = findAudioGap(preference, file.mediaInfo);
		return gap ? [{ file, gap }] : [];
	});
	if (gaps.length === 0) return new Map();

	const itemNames = await loadItemNames(
		mediaType,
		itemId,
		gaps.flatMap(({ file }) => file.episodeIds ?? [])
	);
	const itemColumn = (table: typeof downloadHistory | typeof blocklist) =>
		mediaType === 'movie' ? table.movieId : table.seriesId;
	const imported = await db
		.selectDistinct({ title: downloadHistory.title })
		.from(downloadHistory)
		.where(and(eq(itemColumn(downloadHistory), itemId), eq(downloadHistory.status, 'imported')));
	// The blocklist itself holds against the exact title from one indexer.
	const banned = await db
		.selectDistinct({ title: blocklist.title })
		.from(blocklist)
		.where(and(eq(itemColumn(blocklist), itemId), isNull(blocklist.expiresAt)));
	const titles = [...imported, ...banned].map((row) => row.title);
	return new Map(
		gaps.flatMap(({ file, gap }) => {
			const ownTitle = file.sceneName || file.relativePath;
			const named = taggedLanguages(preference, ownTitle, itemNames);
			if (named.some((language) => gap.missing.includes(language))) return [];
			const audioGap: AudioGap = {
				...gap,
				preference,
				itemNames,
				triedTitles: [...titles, ownTitle],
				file: getFileFacts(file)
			};
			return [[file, audioGap] as const];
		})
	);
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

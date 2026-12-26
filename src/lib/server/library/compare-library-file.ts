/**
 * Compare a release with the library file it would replace, with the audio
 * languages of the file as its probe knows them.
 *
 * A release title names languages, the name of a library file mostly does not:
 * compared by name alone, every release that names a language the quality
 * profile likes beats a file that has had it all along. The probe tells, but
 * many files were never probed: a library scan links an episode file to a known
 * series without looking into it. Such a file is probed here, once.
 */

import { isUpgrade } from '#lib/server/scoring/scorer.js';
import { getActiveFormats, readsLanguages } from '#lib/server/scoring/formats/registry.js';
import { buildExistingAttrs, type ExistingFileRecord } from '#lib/server/scoring/utils.js';
import type { ScoringProfile } from '#lib/server/scoring/types.js';
import {
	knownAudioLanguages,
	wasProbed,
	type ProbedMediaInfo
} from '#lib/server/languages/language-shortfall.js';
import { getLanguageName } from '#lib/shared/languages.js';
import { probeWithinRun } from './probe-run.js';

export interface ComparedLibraryFile extends ExistingFileRecord {
	id: string;
	/** Filled in by the comparison when the file had to be probed. */
	mediaInfo?: ProbedMediaInfo;
	isPlaceholder?: boolean | null;
}

type CompareOptions = Omit<
	NonNullable<Parameters<typeof isUpgrade>[3]>,
	'existingAttrs' | 'existingAudio'
>;

function scoresLanguages(profile: ScoringProfile): boolean {
	return getActiveFormats().some(
		(format) => profile.formatScores[format.id] && readsLanguages(format)
	);
}

/** The profile as it was before the accepted scores of app updates, if it has any. */
function withoutAcceptedScores(profile: ScoringProfile): ScoringProfile | null {
	if (!profile.acceptedFormatIds?.length) return null;
	const formatScores = { ...profile.formatScores };
	for (const id of profile.acceptedFormatIds) delete formatScores[id];
	return { ...profile, formatScores };
}

type Comparison = ReturnType<typeof isUpgrade> & {
	/** Why the file is kept although the release looks better. */
	keptReason?: string;
};

function describeLanguages(codes: string[]): string {
	return codes
		.map((code) => {
			if (code === 'multi') return 'more than one language';
			return code === 'orig' ? 'the original language' : getLanguageName(code);
		})
		.join(', ');
}

function describeLanguageLoss({
	lost,
	possiblyLost
}: ReturnType<typeof isUpgrade>): string | undefined {
	if (lost) {
		return `Higher resolution does not outweigh the loss of ${describeLanguages(lost) || 'the language'}`;
	}
	if (!possiblyLost) return undefined;
	return possiblyLost.length > 0
		? `Languages of the file unknown: not replaced by a release without ${describeLanguages(possiblyLost)}`
		: 'Languages of the file unknown: it may have those of the release already';
}

/**
 * `isUpgrade` for a library file.
 *
 * What the probe finds can only make a release less of an upgrade, never more.
 * So the file is probed only for a release that would win by name, and only if
 * the profile scores languages at all: a search over the whole library does not
 * read the whole library. A run has a time limit for it, see `probe-run.ts`; what
 * is not probed in time has unknown languages, and is then kept unless the
 * release has every wanted one.
 */
export async function compareWithLibraryFile(
	kind: 'movie' | 'episode',
	file: ComparedLibraryFile,
	releaseTitle: string,
	profile: ScoringProfile,
	options: CompareOptions
): Promise<Comparison> {
	const before = withoutAcceptedScores(profile);
	const compare = (existingAudio?: ReturnType<typeof knownAudioLanguages>): Comparison => {
		const compareWith = (scores: ScoringProfile) =>
			isUpgrade(file.sceneName || file.relativePath, releaseTitle, scores, {
				...options,
				existingAttrs: buildExistingAttrs(file),
				existingAudio: existingAudio && { ...existingAudio, isReleaseTitle: !!file.sceneName }
			});
		const result = compareWith(profile);
		if (!before || !result.isUpgrade) return result;

		const resultBefore = compareWith(before);
		if (!resultBefore.isUpgrade) {
			return {
				...result,
				isUpgrade: false,
				closesAudioGap: undefined,
				keptReason: 'Only better because of format scores that came with an app update'
			};
		}
		return resultBefore.closesAudioGap ? { ...result, closesAudioGap: true } : result;
	};

	const isStream = file.isPlaceholder || file.relativePath.toLowerCase().endsWith('.strm');
	if (isStream || !scoresLanguages(profile)) return compare();

	if (!wasProbed(file.mediaInfo)) {
		const byName = compare();
		if (!byName.isUpgrade) return byName;
		// Loaded on demand: it brings along the root folders and the download clients.
		const { probeLibraryFile } = await import('./probe-library-file.js');
		file.mediaInfo =
			(await probeWithinRun(
				file.id,
				async (signal) => (await probeLibraryFile(kind, file.id, signal)).mediaInfo
			)) ?? file.mediaInfo;
	}
	const result = compare(knownAudioLanguages(file.mediaInfo));
	const keptReason = describeLanguageLoss(result);
	return keptReason ? { ...result, keptReason } : result;
}

/**
 * A pack is taken when most of its episodes gain by it, so for some of them the
 * library can have the better file. An automatic download replaces the file of
 * an episode only if it is better, by the comparison that also decides about the
 * grab (UpgradeStage), but for the library as it is at the import.
 */

import type { episodeFiles, series } from '#lib/server/db/schema.js';
import { RESOLUTION_ORDER, type Resolution } from '#lib/server/indexers/parser/types.js';
import {
	languagesTakenFor,
	markMislabelledFiles
} from '#lib/server/languages/language-shortfall.js';
import { getMediaParseStem } from '#lib/server/library/media-utils.js';
import { compareWithEpisodeFiles } from '#lib/server/library/compare-library-file.js';
import { qualityFilter } from '#lib/server/quality/QualityFilter.js';
import { parseRelease } from '#lib/server/scoring/scorer.js';
import type { ReleaseAttributes, ScoringProfile } from '#lib/server/scoring/types.js';
import { createChildLogger } from '#lib/logging/index.js';
import { resolutionTier, type ResolutionTier } from '#lib/utils/resolution.js';
import { findUnmonitoredEpisodes } from './unmonitored-episodes.js';

const logger = createChildLogger({ logDomain: 'imports' as const });

type EpisodeFile = typeof episodeFiles.$inferSelect;

export interface EpisodeUpgrade {
	/** Why the library keeps its file, undefined if the download may replace it. */
	keptReason?: string;
	/** Kept although an episode of the file would gain: the grab decision counts that gain. */
	keptGain: boolean;
	/** Audio languages without which the download is no better than the file. */
	languagesToProve: string[];
}

interface MeasuredVideo {
	width?: number | null;
	height?: number | null;
	containerFormat?: string | null;
}

const TIER_RESOLUTIONS: Record<ResolutionTier, Resolution> = {
	2160: '2160p',
	1440: '1080p',
	1080: '1080p',
	720: '720p',
	576: '480p',
	480: '480p'
};

function measuredResolution(video: MeasuredVideo | null | undefined): Resolution {
	// The dimensions of a .strm that was not probed are made up.
	if (video?.containerFormat === 'strm') return 'unknown';
	const tier = resolutionTier(video?.width, video?.height);
	return tier ? TIER_RESOLUTIONS[tier] : 'unknown';
}

/**
 * A title without a resolution says too little to leave a file out by. The
 * resolution is then that of the file: by its name, else as the probe measured it.
 * The rest still comes from the title, as the grab decision saw it. A profile that
 * gives a resolution a negative score or bans it can put the file below what the
 * grab saw: checkEpisodeUpgrade() then asks what the title alone shows.
 */
function describeDownload(
	title: string,
	path: string,
	video: MeasuredVideo | null | undefined
): ReleaseAttributes | undefined {
	const byTitle = parseRelease(title);
	if (byTitle.resolution !== 'unknown') return undefined;
	const byName = parseRelease(getMediaParseStem(path)).resolution;
	return { ...byTitle, resolution: byName === 'unknown' ? measuredResolution(video) : byName };
}

/** The profile that the grab decision uses for the series. */
async function loadProfile(profileId: string | null): Promise<ScoringProfile | undefined> {
	const profile = profileId ? await qualityFilter.getProfile(profileId) : null;
	if (profile) return profile;
	try {
		return await qualityFilter.getDefaultScoringProfile();
	} catch (error) {
		// Only a database without any profile gets here. Nothing says what is better then.
		logger.debug({ err: error }, 'No quality profile to compare an import with the library');
		return undefined;
	}
}

/** The rule of the comparison that decided, in its order. */
function describeComparison(
	result: Awaited<ReturnType<typeof compareWithEpisodeFiles>>,
	profile: ScoringProfile
): string {
	const { candidate, existing, improvement, keptReason } = result;
	if (candidate.isBanned) return 'the quality profile bans the download';
	if (candidate.protocolRejected) {
		return 'the quality profile does not allow the protocol of the download';
	}
	if (!candidate.meetsMinimum) {
		return `the download scores ${candidate.totalScore}, below the minimum of ${profile.minScore}`;
	}
	if (keptReason) return keptReason;
	if (existing.resolution === 'unknown') {
		return 'its name does not tell its quality, so nothing shows that the download is better';
	}
	const isLower = RESOLUTION_ORDER[candidate.resolution] < RESOLUTION_ORDER[existing.resolution];
	if (isLower && (profile.preventDowngrades || improvement === 0)) {
		return `it has ${existing.resolution}, the download only ${candidate.resolution}`;
	}
	if (result.existingUnidentified) {
		return `its name tells only that it has ${existing.resolution}, and the download has no more`;
	}
	if (improvement > 0) {
		return (
			`the download gains ${improvement} points,` +
			` and the profile asks for more than ${profile.minScoreIncrement}`
		);
	}
	const languages = result.isUnprobed ? ', and its audio languages are not known' : '';
	if (improvement === 0) return `it is as good${languages}`;
	return (
		`it scores ${-improvement} points more` +
		` (${existing.resolution}, the download ${candidate.resolution})`
	);
}

/**
 * Whether the download's file may replace what the library has. One of several
 * episodes has to be better for one that is monitored and worse for none: it is
 * imported for all of them or not at all.
 *
 * @param download.title - of the release; `path` and `mediaInfo` are those of the one file
 * @param download.size - of the one file, which covers `episodeIds`
 * @param download.duplicateOf - the library file that has the same content
 * @param present - the library files of these episodes that are on disk, without streaming
 *   placeholders
 */
export async function checkEpisodeUpgrade(
	show: Pick<typeof series.$inferSelect, 'id' | 'scoringProfileId'>,
	download: {
		title: string;
		path: string;
		mediaInfo?: MeasuredVideo | null;
		size: number;
		protocol: string;
		episodeIds: string[];
		duplicateOf?: string;
	},
	present: EpisodeFile[]
): Promise<EpisodeUpgrade> {
	const isBetter: EpisodeUpgrade = { keptGain: false, languagesToProve: [] };
	// Any copy of an episode is better than none, also in one file with another.
	const unmonitored = await findUnmonitoredEpisodes(download.episodeIds);
	const covers = (id: string) => (file: EpisodeFile) => Boolean(file.episodeIds?.includes(id));
	if (download.episodeIds.some((id) => !unmonitored.has(id) && !present.some(covers(id)))) {
		return isBetter;
	}

	const profile = await loadProfile(show.scoringProfileId);
	if (!profile) return isBetter;

	const replaced = await markMislabelledFiles(
		'series',
		show.id,
		// Its own content replaces nothing.
		present.filter((file) => file.id !== download.duplicateOf)
	);
	const release = {
		title: download.title,
		size: download.size,
		protocol: download.protocol as 'torrent' | 'usenet',
		attributes: describeDownload(download.title, download.path, download.mediaInfo)
	};
	const compareAll = async (as: typeof release) => {
		const compared = [];
		for (const id of download.episodeIds) {
			const files = replaced.filter(covers(id));
			if (files.length === 0) continue;
			const result = await compareWithEpisodeFiles(files, as, profile, {
				episodeCount: download.episodeIds.length
			});
			compared.push({ id, files, result });
		}
		return compared;
	};
	const gainsOf = (compared: Awaited<ReturnType<typeof compareAll>>) =>
		compared.filter(({ id, result }) => result.outcome === 'improved' && !unmonitored.has(id));
	const compared = await compareAll(release);
	if (compared.length === 0) return isBetter;
	if (!profile.upgradesAllowed) {
		return { ...isBetter, keptReason: 'the quality profile allows no upgrades' };
	}

	const gains = gainsOf(compared);
	const loss = compared.find(({ result }) => result.outcome === 'downgraded');
	if (loss || gains.length === 0) {
		// The grab decision has only the title: a gain that shows there is counted
		// again by the next search, whatever the file turned out to be.
		const isCountedByGrab =
			release.attributes !== undefined &&
			gainsOf(await compareAll({ ...release, attributes: undefined })).length > 0;
		return {
			...isBetter,
			keptReason: describeComparison((loss ?? compared[0]).result, profile),
			keptGain: gains.length > 0 || isCountedByGrab
		};
	}
	// One episode that gains without the language is reason enough.
	if (!gains.every(({ result }) => result.closesAudioGap)) return isBetter;
	return {
		...isBetter,
		languagesToProve: gains.flatMap(({ files }) =>
			files.flatMap((file) => languagesTakenFor(file.audioGap, download.title))
		)
	};
}

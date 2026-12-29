/**
 * A pack is taken when most of its episodes gain by it, so for some of them the
 * library can have the better file. An automatic download replaces the file of
 * an episode only if it is better, by the comparison that also decides about the
 * grab (UpgradeStage), but for the library as it is at the import.
 */

import { inArray } from 'drizzle-orm';
import { db } from '#lib/server/db/index.js';
import { episodes, type episodeFiles, type series } from '#lib/server/db/schema.js';
import {
	RESOLUTION_ORDER,
	type Codec,
	type Resolution
} from '#lib/server/indexers/parser/types.js';
import {
	languagesTakenFor,
	markMislabelledFiles
} from '#lib/server/languages/language-shortfall.js';
import { getMediaParseStem } from '#lib/server/library/media-utils.js';
import { getCodecDisplayName } from '#lib/server/library/stream-inventory.js';
import { compareWithEpisodeFiles, OUTCOMES } from '#lib/server/library/compare-library-file.js';
import { qualityFilter } from '#lib/server/quality/QualityFilter.js';
import { parseRelease } from '#lib/server/scoring/scorer.js';
import type { ReleaseAttributes, ScoringProfile } from '#lib/server/scoring/types.js';
import { createChildLogger } from '#lib/logging/index.js';
import type { StreamInventory } from '#lib/types/playback.js';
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
	videoCodec?: string | null;
	videoBitDepth?: number | null;
	videoHdrFormat?: string | null;
	streams?: Pick<StreamInventory, 'video'> | null;
	/** Seconds. */
	runtime?: number | null;
}

const TIER_RESOLUTIONS: Record<ResolutionTier, Resolution> = {
	2160: '2160p',
	1440: '1080p',
	1080: '1080p',
	720: '720p',
	576: '480p',
	480: '480p'
};

/**
 * Encoders cut black bars off: a frame this much short of a resolution, on both
 * sides, can still belong to it.
 */
const CROPPED_SHARE = 0.9;

/**
 * The probe's codec names that stand for one codec of the parser. MPEG-4 is not
 * one of them: Xvid and DivX are both that.
 */
const PROBED_CODECS: Partial<Record<string, Codec>> = {
	'H.264': 'h264',
	HEVC: 'h265',
	AV1: 'av1',
	VP9: 'vp9',
	'VC-1': 'vc1',
	'MPEG-2': 'mpeg2'
};

/** Codecs of cover art, as the probe names them. */
const PICTURE_CODECS = ['MJPEG', 'PNG', 'BMP', 'GIF', 'WEBP'];

/**
 * An automatic download does not replace a file that it runs much shorter than:
 * it may be cut off, or half of a double episode. The limit sits between that
 * half, at 0.5, and a clean episode against a recording of it with adverts, at
 * 0.66 to 0.73, which has to stay replaceable. A PAL speed-up (4 percent) and
 * cut credits and recaps (10 to 15) are what is normal, far above it.
 */
const SHORTER_SHARE = 0.6;

/**
 * A download this close to the running time of its episodes in the metadata is
 * whole, whatever the library file runs: that one can be the wrong one. The
 * metadata is in whole minutes and often rounded.
 */
const EPISODE_TIME_ALLOWANCE = 0.2;

/** A longer running time comes from broken timestamps. */
const LONGEST_RUNTIME_SECONDS = 24 * 60 * 60;

/** What the probe knows about the video, undefined if it did not look at one. */
function probedVideo(media: MeasuredVideo | null | undefined) {
	// The dimensions of a .strm that was not probed are made up.
	if (!media || media.containerFormat === 'strm') return undefined;
	// The summary takes the first video stream, which can be a cover picture. The
	// stream inventory skips attached pictures.
	const stream = media.streams?.video;
	const video = stream
		? {
				width: stream.width,
				height: stream.height,
				codec: getCodecDisplayName(stream.codec),
				bitDepth: stream.bitDepth,
				hdr: stream.hdr
			}
		: {
				width: media.width,
				height: media.height,
				codec: media.videoCodec,
				bitDepth: media.videoBitDepth,
				hdr: media.videoHdrFormat
			};
	return PICTURE_CODECS.includes(video.codec ?? '') ? undefined : video;
}

function measuredResolution(media: MeasuredVideo | null | undefined): Resolution {
	const video = probedVideo(media);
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

/**
 * A release or a library file as the probe found its video, where that is not
 * what `title` says. Undefined if nothing contradicts it.
 */
function describeFile(
	title: string,
	claimed: ReleaseAttributes | undefined,
	media: MeasuredVideo | null | undefined
): { attributes: ReleaseAttributes; contradiction: string } | undefined {
	const video = probedVideo(media);
	if (!video) return undefined;
	const byTitle = parseRelease(title);
	const attributes = { ...(claimed ?? byTitle) };
	const found: string[] = [];

	const { width, height, codec: probedCodec, bitDepth, hdr } = video;
	// A title without a resolution claims none that a frame could fall short of:
	// describeDownload() has already taken that of the file.
	if (width && height) {
		const atMost = resolutionTier(width / CROPPED_SHARE, height / CROPPED_SHARE);
		// Nothing is lower than 480p for the parser: a smaller frame counts as that.
		if (RESOLUTION_ORDER[TIER_RESOLUTIONS[atMost || 480]] < RESOLUTION_ORDER[byTitle.resolution]) {
			attributes.resolution = TIER_RESOLUTIONS[resolutionTier(width, height) || 480];
			found.push(`${width}x${height} where the title says ${byTitle.resolution}`);
		}
	}

	const codec = PROBED_CODECS[probedCodec ?? ''];
	if (codec && byTitle.codec !== 'unknown' && codec !== byTitle.codec) {
		attributes.codec = codec;
		found.push(`${probedCodec} where the title says ${byTitle.codec}`);
	}

	// No HDR format can also mean that the probe could not tell. 8 bit cannot.
	const { hdrFormats } = byTitle;
	const claimsHdr = hdrFormats.some((format) => format !== 'sdr');
	if (claimsHdr && bitDepth === 8 && !hdr) {
		attributes.hdr = null;
		attributes.hdrFormats = [];
		found.push(`8 bit SDR where the title says ${hdrFormats.join(' and ')}`);
	}

	if (found.length === 0) return undefined;
	return { attributes, contradiction: `the file is ${found.join(', ')}` };
}

/** The running time that the probe measured, undefined if it says nothing. */
function measuredSeconds(media: MeasuredVideo | null | undefined) {
	// Nothing about a .strm that was not probed was measured.
	if (media?.containerFormat === 'strm') return undefined;
	const seconds = media?.runtime;
	return seconds && seconds > 0 && seconds <= LONGEST_RUNTIME_SECONDS ? seconds : undefined;
}

/**
 * Why the download is too short to take the place of one of these files,
 * undefined if it is not. Files are compared by their time for each episode.
 */
async function describeShortfall(
	download: { mediaInfo?: MeasuredVideo | null; episodeIds: string[] },
	files: EpisodeFile[]
): Promise<string | undefined> {
	const seconds = measuredSeconds(download.mediaInfo);
	if (!seconds) return undefined;
	const each = seconds / download.episodeIds.length;
	const longer = files.flatMap((file) => {
		const own = measuredSeconds(file.mediaInfo);
		const covered = file.episodeIds?.length;
		const ownEach = own && covered ? own / covered : undefined;
		return ownEach && each < ownEach * SHORTER_SHARE ? [{ ownEach, covered }] : [];
	})[0];
	if (!longer) return undefined;

	const rows = await db
		.select({ minutes: episodes.runtime })
		.from(episodes)
		.where(inArray(episodes.id, download.episodeIds));
	if (rows.every((row) => (row.minutes ?? 0) > 0)) {
		const expected = rows.reduce((sum, row) => sum + row.minutes! * 60, 0);
		if (Math.abs(seconds - expected) <= expected * EPISODE_TIME_ALLOWANCE) return undefined;
	}

	// Rounded apart, so that the numbers never contradict the limit they name.
	const isShared = download.episodeIds.length > 1 || longer.covered! > 1;
	return (
		`${isShared ? 'for each episode ' : ''}it runs ${Math.ceil(longer.ownEach / 60)} minutes,` +
		` the download ${Math.floor(each / 60)}: less than ${SHORTER_SHARE * 100} percent as long`
	);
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
 * The download is judged by what its title says and, where the probe found
 * otherwise, by what the file is. It has to be better both ways, and not run
 * much shorter than what it replaces.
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
	const claimed = await compareAll(release);
	if (claimed.length === 0) return isBetter;
	if (!profile.upgradesAllowed) {
		return { ...isBetter, keptReason: 'the quality profile allows no upgrades' };
	}

	const file = describeFile(download.title, release.attributes, download.mediaInfo);
	const measured = file && (await compareAll({ ...release, attributes: file.attributes }));
	// The worse of the two counts: the probe never makes a download more of an
	// upgrade. Of two equal ones the file's explains it better.
	const compared = claimed.map((byClaim, index) => {
		// Where a library file is not what its own name says either, measuring the
		// download alone would hold it to more than that file.
		const isMisnamed = byClaim.files.some((old) =>
			describeFile(old.sceneName || getMediaParseStem(old.relativePath), undefined, old.mediaInfo)
		);
		const byFile = isMisnamed ? undefined : measured?.[index].result;
		if (!byFile) return { ...byClaim, isMeasured: false };
		const isMeasured = OUTCOMES.indexOf(byFile.outcome) <= OUTCOMES.indexOf(byClaim.result.outcome);
		const result = isMeasured ? byFile : byClaim.result;
		// A language that either one needs for its gain has to be proven.
		const closesAudioGap = byClaim.result.closesAudioGap || byFile.closesAudioGap;
		return { ...byClaim, isMeasured, result: { ...result, closesAudioGap } };
	});
	const gains = gainsOf(compared);
	const loss = compared.find(({ result }) => result.outcome === 'downgraded');
	if (loss || gains.length === 0) {
		// The grab decision has only the title: a gain that shows there is counted
		// again by the next search, whatever the file turned out to be.
		const byTitle = release.attributes
			? await compareAll({ ...release, attributes: undefined })
			: claimed;
		const decisive = loss ?? compared[0];
		const reason = describeComparison(decisive.result, profile);
		return {
			...isBetter,
			keptReason: decisive.isMeasured ? `${reason} (${file?.contradiction})` : reason,
			keptGain: gains.length > 0 || gainsOf(byTitle).length > 0
		};
	}
	// One episode that gains without the language is reason enough.
	const languagesToProve = gains.every(({ result }) => result.closesAudioGap)
		? gains.flatMap(({ files }) =>
				files.flatMap((file) => languagesTakenFor(file.audioGap, download.title))
			)
		: [];
	// The grab decision knows no running time, so it counts the gain again. The
	// language has to be proven all the same: that keeps the download folder.
	const tooShort = await describeShortfall(
		download,
		compared.flatMap(({ files }) => files)
	);
	if (tooShort) return { keptReason: tooShort, keptGain: true, languagesToProve };
	return { ...isBetter, languagesToProve };
}

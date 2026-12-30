/**
 * Decide whether a finished download can never be imported because the
 * release itself is at fault.
 *
 * Asked only once an import has failed. The answer is a fault or null, and
 * null means "unknown": a permission or mount problem, a wrong path mapping, a
 * file ffprobe cannot read or anything else that is not proven here keeps the
 * normal retry path. A fault ends the import for good, so it takes counted
 * proof: sizes, file types that cannot hold a video, and episode numbers
 * written out as such. Words in a file name prove nothing. A title there may be an episode title, a translation, an
 * abbreviation or a random token, and "sample" may be part of any of them.
 */

import { access, constants, readdir, stat } from 'node:fs/promises';
import { basename, dirname, extname, join } from 'node:path';
import { DANGEROUS_EXTENSIONS, DOWNLOAD, EXECUTABLE_EXTENSIONS } from '#lib/config/constants.js';
import { parseEpisodeMarker } from '#lib/server/library/episode-marker.js';
import { getMediaParseStem } from '#lib/server/library/media-utils.js';
import { parseRelease } from '#lib/server/indexers/parser/ReleaseParser.js';
import { isArchiveFileName } from './archive-content.js';
import { isVideoFile, isVideoFileByMagic } from './FileTransfer.js';
import { classifyImportCandidate, isInExtrasFolder } from './import-candidate.js';

export type ReleaseFault =
	'no_video' | 'only_junk' | 'disc_structure' | 'video_too_small' | 'wrong_episodes';

/** Every reason starts with this; the activity page and the startup recovery rely on it. */
export const RELEASE_FAULT_PREFIX = 'Release fault:';

/** User-facing reason stored on the queue row, the history record and the blocklist. */
export const RELEASE_FAULT_MESSAGES: Record<ReleaseFault, string> = {
	no_video: 'Release fault: no video file in the download',
	only_junk: 'Release fault: the download only has files that cannot hold a video',
	disc_structure: 'Release fault: the download is an untouched DVD or a disc image',
	video_too_small: 'Release fault: every video in the download is too small to be the real file',
	wrong_episodes: 'Release fault: the files are not the episodes the release title names'
};

export interface DownloadedFile {
	/** Path inside the download, or the file name when the download is one file. */
	relativePath: string;
	size: number;
	isVideo: boolean;
	/** The name is that of junk, but the content is a video or cannot be read. */
	contradictsName?: true;
}

/**
 * Types that cannot hold a video: what the importer refuses for good anyway,
 * and plain texts, links and pictures. Anything not listed may still turn into
 * one (an archive, a disc image, an obfuscated file), so when in doubt a type
 * stays out.
 */
const JUNK_EXTENSIONS = new Set<string>([
	...DANGEROUS_EXTENSIONS,
	...EXECUTABLE_EXTENSIONS,
	'.txt',
	'.nfo',
	'.url',
	'.htm',
	'.html',
	'.pdf',
	'.jpg',
	'.jpeg',
	'.png',
	'.gif'
]);

const hasJunkName = (path: string) => JUNK_EXTENSIONS.has(extname(path).toLowerCase());

/** Bound the walk; a download beyond this is not judged. */
const MAX_ENTRIES = 5000;
const MAX_DEPTH = 10;

/**
 * Share of the client-reported size that has to be on disk. Not all of it:
 * the size of a usenet job includes the parity data the client deletes.
 */
const MIN_SHARE_ON_DISK = 0.5;

/**
 * List every file of the download. Returns null when any part of it could not
 * be read: what was not seen cannot be ruled out.
 */
export async function listDownloadedFiles(downloadPath: string): Promise<DownloadedFile[] | null> {
	const files: DownloadedFile[] = [];
	let entriesLeft = MAX_ENTRIES;

	const add = async (path: string, relativePath: string, size: number) => {
		const isVideo =
			isVideoFile(path) || (extname(path) === '' && size > 0 && (await isVideoFileByMagic(path)));
		const file: DownloadedFile = { relativePath, size, isVideo };
		if (hasJunkName(path) && !(await isReadableNonVideo(path))) file.contradictsName = true;
		files.push(file);
	};

	const walk = async (dir: string, prefix: string, depth: number): Promise<boolean> => {
		if (depth > MAX_DEPTH) return false;
		for (const entry of await readdir(dir, { withFileTypes: true })) {
			if (entriesLeft-- <= 0) return false;
			const path = join(dir, entry.name);
			const relativePath = join(prefix, entry.name);
			if (entry.isDirectory()) {
				if (!(await walk(path, relativePath, depth + 1))) return false;
				continue;
			}
			// Follows links; a broken one throws and a linked folder is not walked.
			const stats = await stat(path);
			if (!stats.isFile()) return false;
			await add(path, relativePath, stats.size);
		}
		return true;
	};

	try {
		const stats = await stat(downloadPath);
		if (stats.isFile()) {
			await add(downloadPath, basename(downloadPath), stats.size);
			return files;
		}
		return (await walk(downloadPath, '', 0)) ? files : null;
	} catch {
		return null;
	}
}

/** isVideoFileByMagic() answers false for a file it cannot open, which is no proof. */
async function isReadableNonVideo(path: string): Promise<boolean> {
	try {
		await access(path, constants.R_OK);
	} catch {
		return false;
	}
	return !(await isVideoFileByMagic(path));
}

/**
 * Whether the files account for what the client says it downloaded. If they do
 * not, files were moved away (by the user, or by an import attempt that failed
 * later on) or are still on their way, and what is left proves nothing.
 */
export function isDownloadAllThere(
	files: readonly DownloadedFile[],
	downloadSize: number | null | undefined
): boolean {
	if (!downloadSize || downloadSize <= 0) return false;
	const onDisk = files.reduce((sum, file) => sum + file.size, 0);
	return onDisk >= downloadSize * MIN_SHARE_ON_DISK;
}

/**
 * Whether no file of the download is a video or could still become one. Every
 * file has to be known, whatever its size: a single part of an archive or a
 * parity file says that something was not unpacked.
 */
export function hasOnlyJunk(files: readonly DownloadedFile[]): boolean {
	return files.length > 0 && files.every(isJunk);
}

function isJunk(file: DownloadedFile): boolean {
	return !file.isVideo && !file.contradictsName && hasJunkName(file.relativePath);
}

/**
 * The fault of a download in which the importer found no candidate at all.
 * Archives are not judged here (see archive-content.ts): whether the client
 * could not or was not told to unpack them cannot be seen from the files.
 */
export function findFaultWithoutCandidates(
	files: readonly DownloadedFile[],
	context: { releaseTitle: string; isSeries: boolean }
): ReleaseFault | null {
	// An empty folder is what a missing mount or an outside mover looks like.
	if (files.length === 0) return null;

	// A disc image, or the parts of an archive under random names, may hold the
	// video. Below the smallest size floor there is no room for one; above it
	// the type of every file has to rule a video out.
	const unexplainedBytes = files
		.filter((file) => !file.isVideo)
		.reduce((sum, file) => sum + file.size, 0);
	if (unexplainedBytes >= DOWNLOAD.MIN_EPISODE_IMPORT_SIZE_BYTES) {
		return hasOnlyJunk(files) ? 'only_junk' : null;
	}

	const videos = files.filter((file) => file.isVideo);
	if (videos.length === 0) return 'no_video';
	return videos.every((file) => isTooSmall(file, context.isSeries)) ? 'video_too_small' : null;
}

/** The video files of a DVD: menus (`VIDEO_TS.VOB`, `VTS_01_0.VOB`) and titles (`VTS_01_1.VOB`). */
const DVD_FILE = /^(?:VIDEO_TS|VTS_(\d{2})_(\d))\.VOB$/i;
const DISC_IMAGE = /\.(?:iso|img)$/i;

type SizedFile = Pick<DownloadedFile, 'relativePath' | 'size'>;

export interface Disc {
	/** The files of the disc. None of them can be imported by itself. */
	files: Set<string>;
	/** Size of the largest title of a DVD, all its files together, or of the image. */
	mainSize: number;
	/** No file is missing in the numbering of a title. */
	complete: boolean;
}

/**
 * The DVD or disc image a download consists of, or null.
 *
 * A DVD cuts every title into files of 1 GB, so with `VTS_01_1.VOB` and
 * `VTS_01_2.VOB` side by side neither is the whole film. For a series two
 * titles are enough: the names do not say which episode a title is. A title in
 * one file is complete and stays importable, and so is any other `.vob`.
 *
 * A disc in an extras folder is bonus material. The importer takes nothing from
 * there, and it says nothing about the rest of the download.
 */
export function findDisc(files: readonly SizedFile[], isSeries: boolean): Disc | null {
	const dvdFiles: string[] = [];
	const images: SizedFile[] = [];
	const titles = new Map<string, { size: number; parts: number; lastPart: number }>();
	let largeTitles = 0;
	for (const file of files) {
		const { relativePath, size } = file;
		if (isInExtrasFolder(relativePath)) continue;
		if (DISC_IMAGE.test(relativePath) && size >= DOWNLOAD.MIN_IMPORT_SIZE_BYTES) images.push(file);
		const match = DVD_FILE.exec(basename(relativePath));
		if (!match) continue;
		dvdFiles.push(relativePath);
		const part = Number(match[2] ?? 0);
		if (part === 0) continue;
		const key = join(dirname(relativePath), match[1]);
		const title = titles.get(key) ?? { size: 0, parts: 0, lastPart: 0 };
		title.size += size;
		title.parts++;
		title.lastPart = Math.max(title.lastPart, part);
		titles.set(key, title);
		if (size >= DOWNLOAD.MIN_IMPORT_SIZE_BYTES) largeTitles++;
	}

	const allTitles = [...titles.values()];
	// Once one title is cut the rest is menus and extras, not the film.
	const isDvd = allTitles.some((title) => title.parts > 1) || (isSeries && largeTitles > 1);
	if (!isDvd && images.length === 0) return null;
	return {
		files: new Set([...(isDvd ? dvdFiles : []), ...images.map((image) => image.relativePath)]),
		mainSize: Math.max(
			...images.map((image) => image.size),
			...(isDvd ? allTitles.map((title) => title.size) : [])
		),
		complete: !isDvd || allTitles.every((title) => title.parts === title.lastPart)
	};
}

/**
 * List what may belong to a disc. Unlike listDownloadedFiles() this has no
 * limits and does not give up on a broken link: the answer also decides whether
 * a folder may be deleted. `unreadable` says that something could be missing.
 */
export async function listDiscFiles(
	downloadPath: string
): Promise<{ files: SizedFile[]; unreadable: boolean }> {
	const files: SizedFile[] = [];
	let unreadable = false;
	const walk = async (dir: string, prefix: string): Promise<void> => {
		let entries;
		try {
			entries = await readdir(dir, { withFileTypes: true });
		} catch {
			unreadable = true;
			return;
		}
		for (const entry of entries) {
			const relativePath = join(prefix, entry.name);
			if (entry.isDirectory()) {
				await walk(join(dir, entry.name), relativePath);
			} else if (DVD_FILE.test(entry.name) || DISC_IMAGE.test(entry.name)) {
				try {
					files.push({ relativePath, size: (await stat(join(dir, entry.name))).size });
				} catch {
					unreadable = true;
				}
			}
		}
	};
	await walk(downloadPath, '');
	return { files, unreadable };
}

export interface ReleaseContext {
	releaseTitle: string;
	isSeries: boolean;
}

/** No trailer is this large, and hardly a film smaller. Only asked of a file with the right name. */
const MIN_NAMED_VIDEO_BYTES = 200 * 1024 * 1024;

const BONUS_WORDS = /(?<![a-z])(?:making[ ._-]?of|interviews?)(?![a-z])/i;
const BARE_EPISODE = /^(?:e|ep|episode)[ ._-]?\d{1,3}(?!\d)/i;

const isAsLargeAsDisc = (file: SizedFile, disc: Disc) => file.size * 2 >= disc.mainSize;

/**
 * Whether a video next to a disc is the film or an episode and not a clip.
 *
 * Size alone cannot tell: a conversion can be smaller than a making-of. So
 * either the name says what the file is (the title of the release and nothing
 * more, or an episode), or it is at least half as large as the main title.
 */
export function isMainVideoBesideDisc(
	file: SizedFile,
	disc: Disc,
	{ releaseTitle, isSeries }: ReleaseContext
): boolean {
	// A .strm stub points to a video elsewhere; its size means nothing.
	if (extname(file.relativePath).toLowerCase() === '.strm') return true;
	if (isAsLargeAsDisc(file, disc)) return true;
	const stem = getMediaParseStem(file.relativePath);
	if (isSeries && (parseEpisodeMarker(stem) !== null || BARE_EPISODE.test(stem))) return true;
	return (
		file.size >= MIN_NAMED_VIDEO_BYTES &&
		(!BONUS_WORDS.test(stem) || BONUS_WORDS.test(releaseTitle)) &&
		hasSameTitle(stem, releaseTitle)
	);
}

function hasSameTitle(name: string, releaseTitle: string): boolean {
	const [a, b] = [name, releaseTitle].map((text) =>
		parseRelease(text)
			.cleanTitle.toLowerCase()
			.replace(/[^\p{L}\p{N}]+/gu, '')
	);
	return a !== '' && a === b;
}

/** Types that come with a disc and are not the video, in addition to junk. */
const DISC_COMPANIONS = new Set(
	(
		'.ifo .bup .par2 .srt .sub .idx .sup .ass .ssa .vtt .smi' +
		' .tif .tiff .bmp .webp .mp3 .flac .cue .sfv .md5'
	).split(' ')
);

/**
 * Whether a download in which the importer found no candidate is a DVD or a
 * disc image and nothing else that could be the video.
 */
export function isDiscStructure(
	files: readonly DownloadedFile[],
	context: ReleaseContext
): boolean {
	const disc = findDisc(files, context.isSeries);
	if (!disc) return false;
	let unexplainedBytes = 0;
	for (const file of files) {
		if (disc.files.has(file.relativePath)) continue;
		if (file.isVideo) {
			// The importer refuses files for a word in the name. That is no proof
			// against one as large as the film.
			if (isInExtrasFolder(file.relativePath)) continue;
			if (isAsLargeAsDisc(file, disc)) return false;
			if (
				classifyImportCandidate(file.relativePath, file.size, { extensionlessIsVideo: true })
					.importable &&
				isMainVideoBesideDisc(file, disc, context)
			) {
				return false;
			}
			if (extname(file.relativePath).toLowerCase() === '.strm') return false;
			continue;
		}
		if (isJunk(file)) continue;
		if (DISC_COMPANIONS.has(extname(file.relativePath).toLowerCase())) continue;
		// Next to a complete disc an archive holds subtitles or the disc again.
		if (disc.complete && isArchiveFileName(file.relativePath)) continue;
		unexplainedBytes += file.size;
	}
	return unexplainedBytes < DOWNLOAD.MIN_EPISODE_IMPORT_SIZE_BYTES;
}

/**
 * The size floors of the importer (see classifyImportCandidate), and nothing
 * else: a file it refuses for a word in the name or folder is not proven bad.
 */
function isTooSmall(file: DownloadedFile, isSeries: boolean): boolean {
	// A .strm stub is refused because of how the client is configured.
	if (extname(file.relativePath).toLowerCase() === '.strm') return false;
	if (file.size < DOWNLOAD.MIN_EPISODE_IMPORT_SIZE_BYTES) return true;
	// A short episode under an obfuscated name fails the generic floor too, but
	// that is a gap in the name, not in the release.
	return (
		!isSeries &&
		file.size < DOWNLOAD.MIN_IMPORT_SIZE_BYTES &&
		parseEpisodeMarker(getMediaParseStem(file.relativePath)) === null
	);
}

interface EpisodeNumbers {
	/** First and last season, the same for one season. */
	seasons: [number, number];
	/** First and last episode; absent for a season pack. */
	episodes?: [number, number];
}

/**
 * `S01E02`, `1x02` and their multi-episode forms, standing on their own. The
 * second form needs exactly two digits after the `x`, which keeps codecs
 * (`DD5.1x264`) and frame sizes (`1920x1080`) out.
 */
const EPISODE_NUMBERS =
	/(?<![a-z0-9])(?:s(\d{1,2})[ ._-]?e(\d{1,3})|(\d{1,2})x(\d{2}))((?:[ ._-]?e\d{1,3}|-\d{1,3}(?!\d))*)(?![a-z0-9])(?!\.\d(?!\d))/gi;

/** `S01`, or `S01-S03`. One digit is not enough, `S8` is a phone. */
const SEASON_NUMBER = /(?<![a-z0-9])s(\d{2})(?:-s?(\d{2}))?(?![a-z0-9])/gi;

/** What follows the season of a pack. Anything else may make it a word of the title. */
const AFTER_SEASON =
	/^[ ._()[\]-]+(?:(?:19|20)\d{2}|\d{3,4}[pi]|4k|uhd|complete|proper|repack|multi|dual|dl|german|english|french|italian|spanish|web|webrip|webdl|hdtv|dvdrip|dvd|bluray|blu-ray|bdrip|brrip|remux|hdr10|hdr|dv|x26[45]|h\.?26[45]|hevc|av1)(?![a-z0-9])/i;

const span = (values: number[]): [number, number] => [Math.min(...values), Math.max(...values)];

/**
 * The episode numbers a name states in so many words, or null. Stricter than
 * the release parser, which also infers numbers from other digits; that is
 * right for finding a file's episode, but not for ruling a release out. A name
 * with two markers and a special (season or episode 0) are not read either.
 */
function readEpisodeNumbers(name: string): EpisodeNumbers | null {
	const [match, ...others] = [...name.matchAll(EPISODE_NUMBERS)];
	if (!match || others.length > 0) return null;
	const season = Number(match[1] ?? match[3]);
	const episodes = span([match[2] ?? match[4], ...(match[5].match(/\d+/g) ?? [])].map(Number));
	if (season < 1 || episodes[0] < 1) return null;
	return { seasons: [season, season], episodes };
}

/**
 * The numbers a release title promises, or null when in doubt. `1x02` is not
 * read here: in a title it can be a word (`3x33`) or a piece of a codec or
 * audio token, and a promise that was never made would condemn good files.
 */
function readPromisedNumbers(releaseTitle: string): EpisodeNumbers | null {
	const episodes = [...releaseTitle.matchAll(EPISODE_NUMBERS)].filter((match) => match[1]);
	if (episodes.length > 0) {
		return episodes.length === 1 ? readEpisodeNumbers(episodes[0][0]) : null;
	}
	const tokens = [...releaseTitle.matchAll(SEASON_NUMBER)];
	const last = tokens.at(-1);
	if (!last || !AFTER_SEASON.test(releaseTitle.slice(last.index + last[0].length))) return null;
	const seasons = tokens
		.flatMap((match) => [match[1], match[2]])
		.filter((season) => season !== undefined)
		.map(Number);
	return seasons.includes(0) ? null : { seasons: span(seasons) };
}

const overlaps = (a: [number, number], b: [number, number]) => a[0] <= b[1] && b[0] <= a[1];

/**
 * Whether the release contradicts itself: its title names seasons or episodes,
 * every video in it names its own, and none of them is among those promised.
 *
 * Ask only when nothing could be imported. One video without numbers, or one
 * whose numbers agree, is enough for "unknown": the library may lack the season
 * or order the episodes differently.
 */
export function hasOnlyOtherEpisodes(
	files: readonly DownloadedFile[],
	releaseTitle: string
): boolean {
	const promised = readPromisedNumbers(releaseTitle);
	const videos = files.filter((file) => file.isVideo);
	if (!promised || videos.length === 0) return false;
	return videos.every((file) => {
		const found = readEpisodeNumbers(getMediaParseStem(file.relativePath));
		if (!found?.episodes) return false;
		if (!overlaps(found.seasons, promised.seasons)) return true;
		return promised.episodes !== undefined && !overlaps(found.episodes, promised.episodes);
	});
}

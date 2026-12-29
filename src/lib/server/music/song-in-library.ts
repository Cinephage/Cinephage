/**
 * Whether the library already has the song of a downloaded file.
 *
 * A file is left out of the library on this answer, so it is "yes" only when
 * everything that can be known says so. The match of a file to a track does not
 * say it: that can rest on the number alone, and a second disc, a single or
 * another edition has numbers of its own. The library file is asked for its
 * tags, not its database row, because it can have been linked by number too.
 *
 * Even so another recording with the same tags and length, or damage inside a
 * library file, goes unnoticed. So nothing is left out unless the setting here
 * is switched on.
 */

import { promises as fs } from 'node:fs';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { parseBuffer } from 'music-metadata';
import { db } from '#lib/server/db/index.js';
import { settings, trackFiles } from '#lib/server/db/schema.js';
import { musicFileFormat, musicFileTier } from './album-quality.js';
import {
	albumAudioSize,
	normalizeMusicName,
	readAudioTags,
	type TaggedAudioFile
} from './audio-folder.js';
import type { MusicQualityProfile } from './parse-release.js';
import { isAnotherSong, isPlaceholderTitle } from './track-matching.js';

const SETTING_KEY = 'music_import_skip_songs_in_library';

/** Off unless the stored value is exactly "true". */
export function skipsSongsAlreadyInLibrary(): boolean {
	const row = db
		.select({ value: settings.value })
		.from(settings)
		.where(eq(settings.key, SETTING_KEY))
		.get();
	return row?.value === 'true';
}

export function setSkipsSongsAlreadyInLibrary(skip: boolean): void {
	const value = String(skip);
	db.insert(settings)
		.values({ key: SETTING_KEY, value })
		.onConflictDoUpdate({ target: settings.key, set: { value } })
		.run();
}

/** Two rips of one recording differ by the silence around it; a live take by more. */
const MAX_LENGTH_DIFFERENCE_SECONDS = 2;

/**
 * Encoders move the size and the bitrate of the same song by a few percent. A
 * library file further below the download was cut off, or it has a lower bitrate
 * on the same rung. Cover art can hide that in the size, not in the bitrate.
 */
const MIN_SIZE_SHARE = 0.9;

/** How much of the end of a file is read to tell one that was cut off. */
const TAIL_BYTES = 64 * 1024;

/** How a frame of a FLAC file starts when all of them have the same number of samples. */
const FLAC_FRAME = Buffer.from([0xff, 0xf8]);

/** What the header in which an MP3 file gives its own length can be called. */
const MP3_LENGTH_HEADERS = ['Xing', 'Info', 'VBRI'];

/** A run of 0xff bytes longer than any MP3 frame, which has 1441 bytes at most. */
const NO_FRAME = Buffer.alloc(4096, 0xff);

/** An MP3 file is read into memory to count its frames; a longer one is not. */
const MAX_COUNTED_BYTES = 64 * 1024 * 1024;

export async function libraryHasSong(
	file: TaggedAudioFile,
	trackId: string,
	albumTracks: Array<{ id: string; title: string }>,
	library: { root: string; folder: string },
	profile: MusicQualityProfile
): Promise<boolean> {
	const { title } = file;
	if (file.unreadable || !title || isPlaceholderTitle(title)) return false;
	// A title that fits a second track as well does not say which one this is.
	const named = albumTracks.filter((track) => !isAnotherSong(title, track.title));
	if (named.length !== 1 || named[0].id !== trackId) return false;

	const present = db
		.select({ relativePath: trackFiles.relativePath })
		.from(trackFiles)
		.where(eq(trackFiles.trackId, trackId))
		.all();
	for (const { relativePath } of present) {
		const libraryPath = path.join(library.folder, relativePath);
		if (!(await isReached(library.root, libraryPath))) continue;
		if (await holdsSameSong(libraryPath, file, profile)) return true;
	}
	return false;
}

/**
 * Whether a file is there, without a link below the root folder on the way to
 * it. A link can point into a download, and is gone when the client removes that.
 */
async function isReached(root: string, file: string): Promise<boolean> {
	try {
		const [realRoot, realFile] = await Promise.all([fs.realpath(root), fs.realpath(file)]);
		return path.relative(path.join(realRoot, path.relative(root, file)), realFile) === '';
	} catch {
		return false;
	}
}

async function holdsSameSong(
	libraryPath: string,
	file: TaggedAudioFile,
	profile: MusicQualityProfile
): Promise<boolean> {
	const size = await albumAudioSize(libraryPath);
	if (size === null || size < file.sizeBytes * MIN_SIZE_SHARE) return false;

	const name = path.basename(libraryPath);
	const present = await readAudioTags(libraryPath, name, name, size);
	return (
		// A file without audio can still have tags and a length.
		!present.unreadable &&
		isRanked(present) &&
		isRanked(file) &&
		// Letter for letter: a note such as "(Live)" on one of them can be the difference.
		isSameName(present.title, file.title) &&
		isSameName(present.album, file.album) &&
		isSameName(present.artist, file.artist) &&
		!isOtherRecording(present, file) &&
		present.channels === file.channels &&
		present.durationSeconds !== null &&
		file.durationSeconds !== null &&
		Math.abs(present.durationSeconds - file.durationSeconds) <= MAX_LENGTH_DIFFERENCE_SECONDS &&
		musicFileTier(profile, present) <= musicFileTier(profile, file) &&
		(await isWhole(present).catch(() => false)) &&
		!(await isStartOf(present, file)) &&
		(await countsNoLess(present, file))
	);
}

/**
 * Whether the rung of a file says how good it is. WavPack and APE files have none,
 * and a cut-off one can look whole. An MP3 file with another ending has a wrong one.
 */
function isRanked(file: TaggedAudioFile): boolean {
	const format = musicFileFormat(file);
	return format !== 'unknown' && (format === 'mp3' || file.format !== 'MPEG');
}

/** Whether a tag is the same in two files. One that a file lacks says nothing, so it is not. */
function isSameName(a: string | null, b: string | null): boolean {
	const name = normalizeMusicName(a);
	return name !== '' && name === normalizeMusicName(b);
}

/** Whether two files name different recordings: a clean and an explicit one can share all else. */
function isOtherRecording(a: TaggedAudioFile, b: TaggedAudioFile): boolean {
	if (a.recordingId && b.recordingId && a.recordingId !== b.recordingId) return true;
	if (!a.isrcs?.length || !b.isrcs?.length) return false;
	return !a.isrcs.some((isrc) => b.isrcs?.includes(isrc));
}

/**
 * Whether a library file has its audio to the end. The length and a size above
 * the download's do not say it: many files name their length in a header, and
 * half of a file in high quality is still a big file. The tag reader refuses an
 * M4A file that was cut off, and gives the others that are not named here the
 * length they have left. MP3 files are counted in `countedBitrate`.
 */
async function isWhole(present: TaggedAudioFile): Promise<boolean> {
	switch (present.format) {
		case 'FLAC':
			return hasLastFrame(present);
		case 'WAVE': {
			// The file names its size, without the eight bytes up to there.
			const size = (await readRange(present.absolutePath, 4, 8)).readUInt32LE();
			return size + 8 <= present.sizeBytes;
		}
		default:
			return true;
	}
}

/**
 * Looks for the last frame of a FLAC file. A frame carries its own number as one
 * character of UTF-8, four bytes after its start. Files whose frames differ in
 * length or are too long for `TAIL_BYTES` are not recognised.
 */
async function hasLastFrame({ absolutePath, sizeBytes }: TaggedAudioFile): Promise<boolean> {
	const header = await readRange(absolutePath, 0, 26);
	const samples = Number(header.readBigUInt64BE(18) & 0xf_ffff_ffffn);
	const frames = Math.ceil(samples / header.readUInt16BE(8));
	const number = Buffer.from(String.fromCodePoint(frames - 1));

	const tail = await readRange(absolutePath, Math.max(0, sizeBytes - TAIL_BYTES), sizeBytes);
	let at = tail.indexOf(FLAC_FRAME);
	while (at >= 0 && !tail.subarray(at + 4, at + 4 + number.length).equals(number)) {
		at = tail.indexOf(FLAC_FRAME, at + 1);
	}
	return at >= 0;
}

/** Whether the bitrate of a library file is no lower than the download's. */
async function countsNoLess(present: TaggedAudioFile, file: TaggedAudioFile): Promise<boolean> {
	const theirs = await countedBitrate(file);
	const ours = await countedBitrate(present);
	return ours !== null && theirs !== null && ours >= theirs * MIN_SIZE_SHARE;
}

/**
 * The bitrate of a file. For an MP3 file it is the one of all its frames, or null
 * when some of the audio it names is missing. The tag reader takes the length of
 * such a file from a header in its first frame. That stays the same when the file is
 * cut off, and without a quality in it the bitrate is the one of a single frame. The
 * reader counts all frames once that header has no name.
 */
async function countedBitrate(file: TaggedAudioFile): Promise<number | null> {
	if (file.format !== 'MPEG') return file.bitrateKbps;
	if (file.sizeBytes > MAX_COUNTED_BYTES) return null;
	try {
		const bytes = await fs.readFile(file.absolutePath);
		// The tag reader takes seconds for each megabyte of such a run, and nothing
		// else runs meanwhile. A file with one is imported as before.
		if (bytes.includes(NO_FRAME)) return null;
		for (const name of MP3_LENGTH_HEADERS) {
			for (let at = bytes.indexOf(name); at >= 0; at = bytes.indexOf(name, at)) {
				bytes.fill(0, at, at + name.length);
			}
		}
		const { format } = await parseBuffer(
			bytes,
			{ mimeType: 'audio/mpeg' },
			{ duration: true, skipCovers: true }
		);
		const isComplete = Math.round(format.duration ?? 0) >= (file.durationSeconds ?? Infinity);
		return isComplete && format.bitrate ? format.bitrate / 1000 : null;
	} catch {
		return null;
	}
}

/** Whether a library file is a copy of `file` that was stopped before its end. */
async function isStartOf(present: TaggedAudioFile, file: TaggedAudioFile): Promise<boolean> {
	if (present.sizeBytes >= file.sizeBytes) return false;
	const start = Math.max(0, present.sizeBytes - TAIL_BYTES);
	try {
		const [ours, theirs] = await Promise.all(
			[present, file].map(({ absolutePath }) => readRange(absolutePath, start, present.sizeBytes))
		);
		return ours.equals(theirs);
	} catch {
		// A library file that cannot be read to its end is no reason to leave a good one out.
		return true;
	}
}

async function readRange(file: string, start: number, end: number): Promise<Buffer> {
	const handle = await fs.open(file, 'r');
	try {
		const buffer = Buffer.alloc(end - start);
		await handle.read(buffer, 0, buffer.length, start);
		return buffer;
	} finally {
		await handle.close();
	}
}

/**
 * Get subtitle tracks out of a video while reading as little of it as possible.
 *
 * An MKV lists where each of its subtitles is, so a track is fetched with one
 * small read per line. Without a usable index ffmpeg has to go through the whole
 * file, tens of gigabytes for a remux: that read then brings back every track
 * the caller will ask for, not just the first one.
 */

import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { createChildLogger } from '#lib/logging/index.js';
import { IndexedSubtitleReader } from '#lib/server/playback/mkv-subtitles.js';
import type { EmbeddedSubtitleTrack } from '../sync/embedded-tracks.js';
import { videoReadTimeoutMs, withVideoRead } from '../video-reads.js';

const logger = createChildLogger({ logDomain: 'subtitles' as const });
const execFileAsync = promisify(execFile);

export const EXTRACTION_TIMEOUT_MS = 600_000;

/** Codecs ffmpeg can copy (ASS) or convert (the rest) to a text subtitle. */
const ASS_CODECS = new Set(['ass', 'ssa']);

export type TrackFormat = 'srt' | 'ass' | 'sup';

/** The file format a track is written out in; null for a DVD track, which has none here. */
export function trackFormat(track: EmbeddedSubtitleTrack): TrackFormat | null {
	if (track.codec === 'hdmv_pgs_subtitle') return 'sup';
	if (track.kind !== 'text') return null;
	return ASS_CODECS.has(track.codec) ? 'ass' : 'srt';
}

/** Tracks brought back by whole-file reads, by video and stream. Lives as long as one search. */
export class TrackReads {
	private readonly contents = new Map<string, Buffer>();

	/**
	 * One track as SRT, ASS or .sup content. `others` are the tracks that may be
	 * asked for next: a whole-file read brings them back too.
	 */
	async read(
		videoPath: string,
		track: EmbeddedSubtitleTrack,
		others: EmbeddedSubtitleTrack[] = []
	): Promise<Buffer> {
		const known = this.contents.get(this.key(videoPath, track));
		if (known) return known;
		// Queued with the whole-file reads: on a spinning disk, either one slows the other down.
		return withVideoRead(async () => {
			const timeout = await videoReadTimeoutMs(videoPath, EXTRACTION_TIMEOUT_MS);
			return (
				(await readIndexed(videoPath, track, timeout)) ??
				(await this.readWhole(videoPath, track, others, timeout))
			);
		});
	}

	private async readWhole(
		videoPath: string,
		track: EmbeddedSubtitleTrack,
		others: EmbeddedSubtitleTrack[],
		timeout: number
	): Promise<Buffer> {
		const wanted = new Map([[track.index, track]]);
		for (const other of others) {
			if (trackFormat(other) && !this.contents.has(this.key(videoPath, other))) {
				wanted.set(other.index, other);
			}
		}
		const tracks = [...wanted.values()];
		let contents: Buffer[];
		try {
			contents = await copyTracks(videoPath, tracks, timeout);
		} catch (error) {
			// One unreadable track fails the whole run: try the wanted one alone. Not
			// after a time limit (ffmpeg is killed), which would run out again.
			if (tracks.length === 1 || (error as { killed?: boolean }).killed) throw error;
			contents = await copyTracks(videoPath, [track], timeout);
		}
		contents.forEach((content, i) => {
			this.contents.set(this.key(videoPath, tracks[i]), content);
		});
		return contents[0];
	}

	private key(videoPath: string, track: EmbeddedSubtitleTrack): string {
		return `${track.index}:${videoPath}`;
	}
}

/** The track through the index of an MKV; null when that cannot be done. */
async function readIndexed(
	videoPath: string,
	track: EmbeddedSubtitleTrack,
	timeout: number
): Promise<Buffer | null> {
	const started = performance.now();
	const reader = await IndexedSubtitleReader.open(videoPath, track.index);
	if (!reader) return null;
	try {
		const subtitle = await reader.readAll(AbortSignal.timeout(timeout));
		if (!subtitle || subtitle.format !== trackFormat(track)) return null;
		logger.debug(
			{ videoPath, streamIndex: track.index, ms: Math.round(performance.now() - started) },
			'Read an embedded subtitle track through the MKV index'
		);
		return Buffer.from(subtitle.content);
	} finally {
		await reader.close();
	}
}

/** Write tracks out with one ffmpeg run over the whole video. */
async function copyTracks(
	videoPath: string,
	tracks: EmbeddedSubtitleTrack[],
	timeout: number
): Promise<Buffer[]> {
	const workDir = await mkdtemp(join(tmpdir(), 'cinephage-tracks-'));
	try {
		const outputs = tracks.map((track) => {
			const format = trackFormat(track) ?? 'srt';
			return { track, format, path: join(workDir, `${track.index}.${format}`) };
		});
		await execFileAsync(
			process.env.FFMPEG_PATH || 'ffmpeg',
			[
				...['-v', 'error', '-nostdin', '-i', videoPath],
				...outputs.flatMap(({ track, format, path }) => [
					...['-map', `0:${track.index}`],
					...['-c:s', format === 'srt' ? 'srt' : 'copy'],
					...['-f', format, path]
				])
			],
			{ timeout }
		);
		return await Promise.all(outputs.map(({ path }) => readFile(path)));
	} finally {
		await rm(workDir, { recursive: true, force: true });
	}
}

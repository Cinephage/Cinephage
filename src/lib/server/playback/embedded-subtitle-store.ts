/**
 * Embedded text subtitles converted to WebVTT, kept on disk per video file.
 *
 * Most MKV files index their subtitles, and the wanted track is then read in
 * seconds. Otherwise its packets have to be found by reading the whole file,
 * minutes for a 4K remux: that one read writes every text track, and a session
 * that ends does not cancel it, so the next playback finds the result ready.
 */

import type { ChildProcess } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, rename, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createChildLogger } from '#lib/logging/index.js';
import { videoReadTimeoutMs } from '#lib/server/subtitles/video-reads.js';
import { readIndexedSubtitle } from './mkv-subtitles.js';
import { subtitleSidecarFileName } from './recipe.js';
import {
	extractSubtitlesToVtt,
	type SubtitleExtractOptions,
	type SubtitleExtractResult
} from './subtitle-extract.js';

const logger = createChildLogger({ module: 'EmbeddedSubtitleStore', logDomain: 'streams' });

/** Shortest time limit for a read; larger files get longer. */
const EXTRACTION_TIMEOUT_MS = 10 * 60 * 1000;
/** Time limit for converting one subtitle file, which is small. */
const CONVERSION_TIMEOUT_MS = 60 * 1000;
/** Subtitles nobody played for this long are deleted. */
const UNUSED_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

export interface EmbeddedSubtitleRequest {
	/** Playback session asking, see `release`. */
	sessionId: string;
	sourcePath: string;
	streamIndex: number;
	/** Every text subtitle stream of the file, written out when all of it is read. */
	textStreamIndexes: number[];
	ffmpegPath: string;
}

export type EmbeddedSubtitleResult = { ok: true; text: string } | { ok: false; error: string };

interface ExtractionJob {
	dir: string;
	promise: Promise<SubtitleExtractResult>;
	/** Live sessions that want the result. */
	sessions: Set<string>;
	child: ChildProcess | null;
	abort: AbortController;
}

export class EmbeddedSubtitleStore {
	private readonly jobs = new Map<string, ExtractionJob>();

	constructor(private readonly root: () => string) {}

	/** WebVTT text of one stream, in file time. */
	async get(request: EmbeddedSubtitleRequest): Promise<EmbeddedSubtitleResult> {
		let dir: string;
		try {
			// Size and time are part of the key: a replaced file is a new entry.
			const { size, mtimeMs } = await stat(request.sourcePath);
			const key = createHash('sha256')
				.update(`${request.sourcePath}\0${size}\0${mtimeMs}`)
				.digest('hex')
				.slice(0, 32);
			dir = join(this.root(), key);
		} catch (error) {
			return { ok: false, error: error instanceof Error ? error.message : String(error) };
		}

		const stored = await this.read(dir, request.streamIndex);
		if (stored !== null) return { ok: true, text: stored };

		let result = await this.runJob(`${dir}:index:${request.streamIndex}`, dir, request, (job) =>
			this.extractIndexed(job, request)
		);
		if (!result.ok) {
			const streams = request.textStreamIndexes.includes(request.streamIndex)
				? request.textStreamIndexes
				: [request.streamIndex];
			result = await this.runJob(`${dir}:${streams.join(',')}`, dir, request, (job) =>
				this.extractAll(job, streams, request)
			);
		}
		if (!result.ok) return { ok: false, error: result.error ?? 'subtitle extraction failed' };
		const text = await this.read(dir, request.streamIndex);
		return text === null ? { ok: false, error: 'subtitle output missing' } : { ok: true, text };
	}

	/**
	 * A session ended. Its extraction goes on so the work is not lost, until
	 * another one needs the disk.
	 */
	release(sessionId: string): void {
		for (const job of this.jobs.values()) job.sessions.delete(sessionId);
	}

	/** Kill every extraction and wait for it to be cleaned up. */
	async clear(): Promise<void> {
		const pending = [...this.jobs.values()].map((job) => job.promise);
		this.cancelJobs(() => true);
		await Promise.all(pending);
	}

	private cancelJobs(matches: (job: ExtractionJob) => boolean): void {
		for (const [key, job] of this.jobs) {
			if (!matches(job)) continue;
			job.abort.abort();
			job.child?.kill('SIGKILL');
			this.jobs.delete(key);
		}
	}

	/** Join the job running under this key, or start it. */
	private runJob(
		jobKey: string,
		dir: string,
		request: EmbeddedSubtitleRequest,
		extract: (job: ExtractionJob) => Promise<SubtitleExtractResult>
	): Promise<SubtitleExtractResult> {
		const running = this.jobs.get(jobKey);
		if (running) {
			running.sessions.add(request.sessionId);
			return running.promise;
		}
		// The disk goes to what someone is waiting for. An abandoned read of this
		// same file is kept: it may be about to deliver this very track.
		this.cancelJobs((other) => other.sessions.size === 0 && other.dir !== dir);
		const job: ExtractionJob = {
			dir,
			promise: Promise.resolve({ ok: false }),
			sessions: new Set([request.sessionId]),
			child: null,
			abort: new AbortController()
		};
		job.promise = extract(job)
			.catch((error: unknown) => ({
				ok: false,
				error: error instanceof Error ? error.message : String(error)
			}))
			.finally(() => {
				if (this.jobs.get(jobKey) === job) this.jobs.delete(jobKey);
			});
		this.jobs.set(jobKey, job);
		return job.promise;
	}

	/** Fetch one track through the MKV index. */
	private extractIndexed(
		job: ExtractionJob,
		request: EmbeddedSubtitleRequest
	): Promise<SubtitleExtractResult> {
		return this.publish(job, request, async (tempDir) => {
			const subtitle = await readIndexedSubtitle(
				request.sourcePath,
				request.streamIndex,
				job.abort.signal
			);
			if (!subtitle) return { ok: false, error: 'subtitles not indexed' };
			const sourcePath = join(tempDir, `source.${subtitle.format}`);
			await writeFile(sourcePath, subtitle.content);
			const result = await this.convert(job, {
				sourcePath,
				outputs: [{ streamIndex: 0, outPath: this.outputIn(tempDir, request.streamIndex) }],
				timeoutMs: CONVERSION_TIMEOUT_MS,
				ffmpegPath: request.ffmpegPath
			});
			return { ...result, written: [request.streamIndex] };
		});
	}

	/** Write every text track out by reading the whole file. */
	private extractAll(
		job: ExtractionJob,
		streams: number[],
		request: EmbeddedSubtitleRequest
	): Promise<SubtitleExtractResult> {
		return this.publish(job, request, async (tempDir) => {
			// Not queued behind the background whole-file reads (withVideoRead):
			// someone is watching and waiting for this one.
			const timeoutMs = await videoReadTimeoutMs(request.sourcePath, EXTRACTION_TIMEOUT_MS);
			const run = (indexes: number[]) =>
				this.convert(job, {
					sourcePath: request.sourcePath,
					outputs: indexes.map((streamIndex) => ({
						streamIndex,
						outPath: this.outputIn(tempDir, streamIndex)
					})),
					timeoutMs,
					ffmpegPath: request.ffmpegPath
				});

			let written = streams;
			let result = await run(written);
			if (!result.ok && streams.length > 1 && !job.abort.signal.aborted) {
				// One unreadable track fails the whole run: try the wanted one alone.
				written = [request.streamIndex];
				result = await run(written);
			}
			if (!result.ok && !job.abort.signal.aborted) {
				logger.warn(
					{ sourcePath: request.sourcePath, streams: written, error: result.error },
					'Embedded subtitle extraction failed'
				);
			}
			return { ...result, written };
		});
	}

	private outputIn(tempDir: string, streamIndex: number): string {
		return join(tempDir, subtitleSidecarFileName(streamIndex));
	}

	private async convert(
		job: ExtractionJob,
		options: SubtitleExtractOptions
	): Promise<SubtitleExtractResult> {
		const cancelled = { ok: false, error: 'subtitle extraction cancelled' };
		if (job.abort.signal.aborted) return cancelled;
		const result = await extractSubtitlesToVtt({
			...options,
			onSpawn: (child) => {
				job.child = child;
			}
		});
		job.child = null;
		return job.abort.signal.aborted ? cancelled : result;
	}

	/** Run `write` in a scratch directory, then move the finished tracks in place. */
	private async publish(
		job: ExtractionJob,
		request: EmbeddedSubtitleRequest,
		write: (tempDir: string) => Promise<SubtitleExtractResult & { written?: number[] }>
	): Promise<SubtitleExtractResult> {
		const startedAt = Date.now();
		// Written aside and moved when complete: a half-written file is never served.
		const tempDir = `${job.dir}.${randomUUID()}.tmp`;
		try {
			await mkdir(tempDir, { recursive: true });
			const { written = [], ...result } = await write(tempDir);
			if (!result.ok) return result;
			await mkdir(job.dir, { recursive: true });
			for (const streamIndex of written) {
				await rename(this.outputIn(tempDir, streamIndex), this.outputIn(job.dir, streamIndex));
			}
			logger.info(
				{ sourcePath: request.sourcePath, streams: written, tookMs: Date.now() - startedAt },
				'Embedded subtitles written out for playback'
			);
			await this.prune();
			return result;
		} finally {
			await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
		}
	}

	private async read(dir: string, streamIndex: number): Promise<string | null> {
		try {
			const text = await readFile(join(dir, subtitleSidecarFileName(streamIndex)), 'utf8');
			const now = new Date();
			// The directory time says when it was last played, for `prune`.
			await utimes(dir, now, now).catch(() => undefined);
			return text;
		} catch {
			return null;
		}
	}

	private async prune(): Promise<void> {
		const root = this.root();
		const oldest = Date.now() - UNUSED_MAX_AGE_MS;
		for (const entry of await readdir(root).catch(() => [])) {
			const path = join(root, entry);
			try {
				if ((await stat(path)).mtimeMs < oldest) await rm(path, { recursive: true, force: true });
			} catch {
				// Already gone.
			}
		}
	}
}

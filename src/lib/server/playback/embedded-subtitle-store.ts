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
import { IndexedSubtitleReader, type IndexedSubtitle } from './mkv-subtitles.js';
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
/** Passage served early: a little before the position, for lines still on screen. */
const WINDOW_BEFORE_SEC = 30;
const WINDOW_AFTER_SEC = 5 * 60;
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
	/** The indexed read behind this job, null when the file has no usable index. */
	reader: Promise<IndexedSubtitleReader | null> | null;
}

export class EmbeddedSubtitleStore {
	private readonly jobs = new Map<string, ExtractionJob>();

	constructor(private readonly root: () => string) {}

	/** WebVTT text of one stream, in file time. */
	async get(request: EmbeddedSubtitleRequest): Promise<EmbeddedSubtitleResult> {
		const dir = await this.directoryOf(request.sourcePath);
		if (!dir) return { ok: false, error: 'video file not readable' };
		const stored = await this.read(dir, request.streamIndex);
		if (stored !== null) return { ok: true, text: stored };

		const indexed = this.indexedJob(dir, request);
		let result = await indexed.promise;
		// Cancelled means nobody waits any more: no reason to read the whole file.
		if (!result.ok && !indexed.abort.signal.aborted) {
			const streams = request.textStreamIndexes.includes(request.streamIndex)
				? request.textStreamIndexes
				: [request.streamIndex];
			result = await this.runJob(`${dir}:${streams.join(',')}`, dir, request, (job) =>
				this.extractAll(job, streams, request)
			).promise;
		}
		if (!result.ok) return { ok: false, error: result.error ?? 'subtitle extraction failed' };
		const text = await this.read(dir, request.streamIndex);
		return text === null ? { ok: false, error: 'subtitle output missing' } : { ok: true, text };
	}

	/**
	 * The lines around a file time, ready long before the whole track, whose
	 * extraction this starts too. Fails at once when the file is not indexed.
	 */
	async getWindow(
		request: EmbeddedSubtitleRequest,
		atSec: number
	): Promise<EmbeddedSubtitleResult> {
		const dir = await this.directoryOf(request.sourcePath);
		if (!dir) return { ok: false, error: 'video file not readable' };
		const stored = await this.read(dir, request.streamIndex);
		if (stored !== null) return { ok: true, text: stored };

		const reader = await this.indexedJob(dir, request).reader;
		const subtitle = await reader?.readWindow(
			(atSec - WINDOW_BEFORE_SEC) * 1000,
			(atSec + WINDOW_AFTER_SEC) * 1000
		);
		if (!subtitle) return { ok: false, error: 'subtitles not indexed' };
		if (!subtitle.content) return { ok: true, text: 'WEBVTT\n\n' };

		const tempDir = `${dir}.${randomUUID()}.tmp`;
		try {
			await mkdir(tempDir, { recursive: true });
			const result = await extractSubtitlesToVtt(
				await this.conversionOf(subtitle, tempDir, request)
			);
			if (!result.ok) return { ok: false, error: result.error ?? 'subtitle conversion failed' };
			const text = await readFile(this.outputIn(tempDir, request.streamIndex), 'utf8');
			return { ok: true, text };
		} catch (error) {
			return { ok: false, error: error instanceof Error ? error.message : String(error) };
		} finally {
			await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
		}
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

	/** Where the subtitles of a video are kept; null when it cannot be read. */
	private async directoryOf(sourcePath: string): Promise<string | null> {
		try {
			// Size and time are part of the key: a replaced file is a new entry.
			const { size, mtimeMs } = await stat(sourcePath);
			const key = createHash('sha256')
				.update(`${sourcePath}\0${size}\0${mtimeMs}`)
				.digest('hex')
				.slice(0, 32);
			return join(this.root(), key);
		} catch {
			return null;
		}
	}

	private indexedJob(dir: string, request: EmbeddedSubtitleRequest): ExtractionJob {
		return this.runJob(`${dir}:index:${request.streamIndex}`, dir, request, (job) => {
			job.reader = IndexedSubtitleReader.open(request.sourcePath, request.streamIndex);
			return this.extractIndexed(job, job.reader, request).finally(async () =>
				(await job.reader)?.close()
			);
		});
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
	): ExtractionJob {
		const running = this.jobs.get(jobKey);
		if (running) {
			running.sessions.add(request.sessionId);
			return running;
		}
		// The disk goes to what someone is waiting for. An abandoned read of this
		// same file is kept: it may be about to deliver this very track.
		this.cancelJobs((other) => other.sessions.size === 0 && other.dir !== dir);
		const job: ExtractionJob = {
			dir,
			promise: Promise.resolve({ ok: false }),
			sessions: new Set([request.sessionId]),
			child: null,
			abort: new AbortController(),
			reader: null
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
		return job;
	}

	/** Fetch one track through the MKV index. */
	private extractIndexed(
		job: ExtractionJob,
		opening: Promise<IndexedSubtitleReader | null>,
		request: EmbeddedSubtitleRequest
	): Promise<SubtitleExtractResult> {
		return this.publish(job, request, async (tempDir) => {
			const subtitle = await (await opening)?.readAll(job.abort.signal);
			if (!subtitle) return { ok: false, error: 'subtitles not indexed' };
			const result = await this.convert(job, await this.conversionOf(subtitle, tempDir, request));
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

	/** Save the text read from the index and describe its conversion to WebVTT. */
	private async conversionOf(
		subtitle: IndexedSubtitle,
		tempDir: string,
		request: EmbeddedSubtitleRequest
	): Promise<SubtitleExtractOptions> {
		const sourcePath = join(tempDir, `source.${subtitle.format}`);
		await writeFile(sourcePath, subtitle.content);
		return {
			sourcePath,
			outputs: [{ streamIndex: 0, outPath: this.outputIn(tempDir, request.streamIndex) }],
			timeoutMs: CONVERSION_TIMEOUT_MS,
			ffmpegPath: request.ffmpegPath
		};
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

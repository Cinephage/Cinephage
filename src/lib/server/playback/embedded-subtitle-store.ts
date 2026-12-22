/**
 * Embedded text subtitles converted to WebVTT, kept on disk per video file.
 *
 * Subtitle packets are spread over the whole file, so writing one track out
 * means reading all of it: minutes for a 4K remux. The work therefore belongs
 * to the file and not to a playback session: one read writes every text track,
 * a session that ends does not cancel it, and the next playback finds the
 * result ready.
 */

import type { ChildProcess } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, rename, rm, stat, utimes } from 'node:fs/promises';
import { join } from 'node:path';
import { createChildLogger } from '#lib/logging/index.js';
import { videoReadTimeoutMs } from '#lib/server/subtitles/video-reads.js';
import { subtitleSidecarFileName } from './recipe.js';
import { extractSubtitlesToVtt, type SubtitleExtractResult } from './subtitle-extract.js';

const logger = createChildLogger({ module: 'EmbeddedSubtitleStore', logDomain: 'streams' });

/** Shortest time limit for a read; larger files get longer. */
const EXTRACTION_TIMEOUT_MS = 10 * 60 * 1000;
/** Subtitles nobody played for this long are deleted. */
const UNUSED_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

export interface EmbeddedSubtitleRequest {
	/** Playback session asking, see `release`. */
	sessionId: string;
	sourcePath: string;
	streamIndex: number;
	/** Every text subtitle stream of the file, written out in the same read. */
	textStreamIndexes: number[];
	ffmpegPath: string;
}

export type EmbeddedSubtitleResult = { ok: true; text: string } | { ok: false; error: string };

interface ExtractionJob {
	promise: Promise<SubtitleExtractResult>;
	/** Live sessions that want the result. */
	sessions: Set<string>;
	child: ChildProcess | null;
	cancelled: boolean;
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

		const streams = request.textStreamIndexes.includes(request.streamIndex)
			? request.textStreamIndexes
			: [request.streamIndex];
		const jobKey = `${dir}:${streams.join(',')}`;
		let job = this.jobs.get(jobKey);
		if (!job) {
			this.cancelJobs((other) => other.sessions.size === 0);
			job = this.startJob(jobKey, dir, streams, request);
		}
		job.sessions.add(request.sessionId);

		const result = await job.promise;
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
			job.cancelled = true;
			job.child?.kill('SIGKILL');
			this.jobs.delete(key);
		}
	}

	private startJob(
		jobKey: string,
		dir: string,
		streams: number[],
		request: EmbeddedSubtitleRequest
	): ExtractionJob {
		const job: ExtractionJob = {
			promise: Promise.resolve({ ok: false }),
			sessions: new Set(),
			child: null,
			cancelled: false
		};
		job.promise = this.extract(job, dir, streams, request)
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

	private async extract(
		job: ExtractionJob,
		dir: string,
		streams: number[],
		request: EmbeddedSubtitleRequest
	): Promise<SubtitleExtractResult> {
		const startedAt = Date.now();
		// Written aside and moved when complete: a half-written file is never served.
		const tempDir = `${dir}.${randomUUID()}.tmp`;
		// Not queued behind the background whole-file reads (withVideoRead):
		// someone is watching and waiting for this one.
		const timeoutMs = await videoReadTimeoutMs(request.sourcePath, EXTRACTION_TIMEOUT_MS);
		const run = async (indexes: number[]): Promise<SubtitleExtractResult> => {
			if (job.cancelled) return { ok: false, error: 'subtitle extraction cancelled' };
			const result = await extractSubtitlesToVtt({
				sourcePath: request.sourcePath,
				outputs: indexes.map((streamIndex) => ({
					streamIndex,
					outPath: join(tempDir, subtitleSidecarFileName(streamIndex))
				})),
				timeoutMs,
				ffmpegPath: request.ffmpegPath,
				onSpawn: (child) => {
					job.child = child;
				}
			});
			job.child = null;
			return job.cancelled ? { ok: false, error: 'subtitle extraction cancelled' } : result;
		};

		try {
			await mkdir(tempDir, { recursive: true });
			let written = streams;
			let result = await run(written);
			if (!result.ok && streams.length > 1 && !job.cancelled) {
				// One unreadable track fails the whole run: try the wanted one alone.
				written = [request.streamIndex];
				result = await run(written);
			}
			if (!result.ok) {
				if (!job.cancelled) {
					logger.warn(
						{ sourcePath: request.sourcePath, streams: written, error: result.error },
						'Embedded subtitle extraction failed'
					);
				}
				return result;
			}
			await mkdir(dir, { recursive: true });
			for (const streamIndex of written) {
				const name = subtitleSidecarFileName(streamIndex);
				await rename(join(tempDir, name), join(dir, name));
			}
			logger.info(
				{ sourcePath: request.sourcePath, streams: written, tookMs: Date.now() - startedAt },
				'Embedded subtitles written out for playback'
			);
			await this.prune();
			return { ok: true };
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

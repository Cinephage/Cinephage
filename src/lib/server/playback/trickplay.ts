/**
 * Trickplay (scrub preview) service.
 *
 * Generates sprite sheets in two ffmpeg passes: sample one frame per
 * `intervalSec` into numbered tile JPEGs (keyframe-only decode), then pack the
 * actual sampled tiles into 10x10 sheets. The sheet count comes from the tiles
 * ffmpeg produced, never from container duration alone. Writes the sheets and
 * an `index.json` manifest into `<trickplayRoot>/<kind>/<fileId>/` and serves
 * the metadata + sheets from cache. Generation is lazy on the first metadata
 * request (the response is `state: 'pending'` until the job finishes) and can
 * be awaited by the media player task section. One encoder process at a time
 * keeps a preview build from starving active playback sessions.
 */

import { spawn } from 'node:child_process';
import { access, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createChildLogger } from '#lib/logging/index.js';
import { getPlaybackSettings, resolveTrickplayRoot } from '#lib/server/settings/playback.js';
export { resolveTrickplayRoot };
import { getFfmpegPath } from './ffmpeg.js';
import { runFFprobe, type FFprobeOutput } from '#lib/server/library/ffprobe.js';
import type { MediaInfoSummaryLike } from '#lib/server/library/stream-inventory.js';
import type { PlaybackSettings } from '#lib/validation/schemas.js';
import type { TrickplayInfo } from '#lib/types/playback.js';
import {
	buildBaseTrickplayInfo,
	buildReadyTrickplayInfo,
	buildTrickplayExtractFfmpegArgs,
	buildTrickplaySheetLayout,
	buildTrickplayTileFfmpegArgs,
	computeTileHeight,
	manifestMatchesSource,
	normalizeTileWidth,
	parseTrickplaySheetName,
	parseTrickplayTileIndex,
	TRICKPLAY_COLUMNS,
	TRICKPLAY_MANIFEST_VERSION,
	TRICKPLAY_ROWS,
	trickplayFrameFileName,
	type TrickplayManifest,
	type TrickplayManifestSheet
} from './trickplay-layout.js';

const logger = createChildLogger({ module: 'TrickplayService', logDomain: 'streams' });

const MANIFEST_NAME = 'index.json';
const FAILURE_COOLDOWN_MS = 60_000;
const FFMPEG_TIMEOUT_MS = 30 * 60 * 1000;
const STREAM_SHORTCUT = /\.strm$/i;

export type TrickplayJobStatus = 'ready' | 'skipped' | 'disabled' | 'failed';

export interface TrickplayJobResult {
	status: TrickplayJobStatus;
	error?: string;
}

export interface TrickplaySourceFile {
	kind: 'movie' | 'episode';
	fileId: string;
	absolutePath: string;
	size: number;
	relativePath?: string;
	mediaInfo: MediaInfoSummaryLike | null;
}

export interface TrickplayFacts {
	durationSec: number | null;
	videoWidth?: number;
	videoHeight?: number;
	videoStreamIndex?: number;
}

export type FfmpegRunner = (
	args: string[],
	ffmpegPath: string
) => Promise<{ ok: boolean; error?: string }>;

export interface TrickplayServiceOptions {
	root?: string | (() => string);
	ffmpegPath?: () => string;
	settingsProvider?: () => Promise<PlaybackSettings>;
	runFfmpeg?: FfmpegRunner;
	probe?: (filePath: string) => Promise<FFprobeOutput | null>;
	now?: () => number;
	maxConcurrent?: number;
}

/** Default trickplay cache root; separate from the cleaning transcode temp root. */
function defaultRoot(): string {
	return resolveTrickplayRoot();
}

/** Spawn ffmpeg and wait for exit; stderr is kept for the failure message. */
export const runFfmpegProcess: FfmpegRunner = (args, ffmpegPath) =>
	new Promise((resolve) => {
		let stderr = '';
		let settled = false;
		const finish = (result: { ok: boolean; error?: string }) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			resolve(result);
		};
		const proc = spawn(ffmpegPath, args, { stdio: ['ignore', 'ignore', 'pipe'] });
		proc.stderr.on('data', (data: Buffer) => {
			stderr += data.toString();
			if (stderr.length > 4000) stderr = stderr.slice(-4000);
		});
		const timer = setTimeout(() => {
			proc.kill('SIGKILL');
			finish({ ok: false, error: `ffmpeg trickplay timed out after ${FFMPEG_TIMEOUT_MS / 1000}s` });
		}, FFMPEG_TIMEOUT_MS);
		proc.on('error', (error) => finish({ ok: false, error: error.message }));
		proc.on('close', (code) => {
			if (code === 0) finish({ ok: true });
			else finish({ ok: false, error: stderr.trim() || `ffmpeg exited with code ${code}` });
		});
	});

function isValidFileId(fileId: string): boolean {
	return /^[A-Za-z0-9_-]{1,128}$/.test(fileId);
}

export class TrickplayService {
	private readonly rootProvider: () => string;
	private readonly ffmpegPath: () => string;
	private readonly settingsProvider: () => Promise<PlaybackSettings>;
	private readonly runFfmpeg: FfmpegRunner;
	private readonly probe: (filePath: string) => Promise<FFprobeOutput | null>;
	private readonly now: () => number;
	private readonly maxConcurrent: number;
	private active = 0;
	private waiters: Array<() => void> = [];
	private readonly jobs = new Map<string, Promise<TrickplayJobResult>>();
	private readonly failures = new Map<string, { at: number; error: string }>();

	constructor(options: TrickplayServiceOptions = {}) {
		const root = options.root ?? defaultRoot;
		this.rootProvider = typeof root === 'function' ? root : () => root;
		this.ffmpegPath = options.ffmpegPath ?? getFfmpegPath;
		this.settingsProvider = options.settingsProvider ?? getPlaybackSettings;
		this.runFfmpeg = options.runFfmpeg ?? runFfmpegProcess;
		this.probe = options.probe ?? ((filePath) => runFFprobe(filePath));
		this.now = options.now ?? (() => Date.now());
		this.maxConcurrent = Math.max(1, options.maxConcurrent ?? 1);
	}

	private root(): string {
		return this.rootProvider();
	}

	private dirFor(kind: 'movie' | 'episode', fileId: string): string {
		return join(this.root(), kind, fileId);
	}

	private keyFor(kind: 'movie' | 'episode', fileId: string): string {
		return `${kind}:${fileId}`;
	}

	private async withSlot<T>(work: () => Promise<T>): Promise<T> {
		while (this.active >= this.maxConcurrent) {
			await new Promise<void>((resolve) => this.waiters.push(resolve));
		}
		this.active += 1;
		try {
			return await work();
		} finally {
			this.active -= 1;
			const next = this.waiters.shift();
			if (next) next();
		}
	}

	private async sourceKey(file: TrickplaySourceFile): Promise<string | null> {
		try {
			const stats = await stat(file.absolutePath);
			return `${stats.size}:${Math.trunc(stats.mtimeMs)}`;
		} catch {
			return null;
		}
	}

	private async readManifest(dir: string): Promise<TrickplayManifest | null> {
		try {
			const raw = await readFile(join(dir, MANIFEST_NAME), 'utf8');
			const parsed = JSON.parse(raw) as Partial<TrickplayManifest>;
			if (
				parsed.version !== TRICKPLAY_MANIFEST_VERSION ||
				(parsed.kind !== 'movie' && parsed.kind !== 'episode') ||
				typeof parsed.fileId !== 'string' ||
				typeof parsed.sourceKey !== 'string' ||
				typeof parsed.intervalSec !== 'number' ||
				typeof parsed.tileWidth !== 'number' ||
				typeof parsed.tileHeight !== 'number' ||
				typeof parsed.durationSec !== 'number' ||
				typeof parsed.tileCount !== 'number' ||
				!Array.isArray(parsed.sheets) ||
				parsed.sheets.length === 0
			) {
				return null;
			}
			return parsed as TrickplayManifest;
		} catch {
			return null;
		}
	}

	private async manifestReady(
		dir: string,
		file: TrickplaySourceFile,
		sourceKey: string,
		settings: PlaybackSettings
	): Promise<TrickplayManifest | null> {
		if (!isValidFileId(file.fileId)) return null;
		const manifest = await this.readManifest(dir);
		if (!manifest) return null;
		const tileWidth = normalizeTileWidth(settings.trickplayWidth);
		if (
			!manifestMatchesSource(manifest, {
				kind: file.kind,
				fileId: file.fileId,
				sourceKey,
				intervalSec: settings.trickplayIntervalSec,
				tileWidth
			})
		) {
			return null;
		}
		for (const sheet of manifest.sheets) {
			if (parseTrickplaySheetName(sheet.file) === null) return null;
			try {
				await access(join(dir, sheet.file));
			} catch {
				return null;
			}
		}
		return manifest;
	}

	/** Resolve duration/dimensions/video index, probing only when the summary lacks them. */
	private async resolveFacts(file: TrickplaySourceFile): Promise<TrickplayFacts> {
		const info = file.mediaInfo;
		let durationSec = info?.streams?.durationSec ?? info?.runtime ?? null;
		let videoWidth = info?.streams?.video?.width ?? info?.width;
		let videoHeight = info?.streams?.video?.height ?? info?.height;
		let videoStreamIndex = info?.streams?.video?.index;

		const needsProbe =
			durationSec === null ||
			!Number.isFinite(durationSec) ||
			durationSec <= 0 ||
			!videoWidth ||
			!videoHeight ||
			videoStreamIndex === undefined;
		if (!needsProbe) {
			return { durationSec, videoWidth, videoHeight, videoStreamIndex };
		}

		const output = await this.probe(file.absolutePath);
		if (output) {
			const duration = Number(output.format?.duration);
			if (Number.isFinite(duration) && duration > 0) durationSec = duration;
			const video =
				output.streams.find(
					(stream) => stream.codec_type === 'video' && stream.disposition?.attached_pic !== 1
				) ?? output.streams.find((stream) => stream.codec_type === 'video');
			if (video) {
				videoStreamIndex ??= video.index;
				videoWidth ??= video.width;
				videoHeight ??= video.height;
			}
		}

		return {
			durationSec:
				typeof durationSec === 'number' && Number.isFinite(durationSec) && durationSec > 0
					? durationSec
					: null,
			videoWidth,
			videoHeight,
			videoStreamIndex
		};
	}

	private baseInfo(
		state: 'pending' | 'disabled' | 'unavailable',
		settings: PlaybackSettings,
		facts: TrickplayFacts
	): TrickplayInfo {
		return buildBaseTrickplayInfo(
			state,
			settings,
			facts.durationSec,
			facts.videoWidth,
			facts.videoHeight
		);
	}

	/**
	 * Metadata for the player: `ready` serves the manifest, `pending` queues a
	 * generation job once, and disabled/failed states fall back honestly.
	 */
	async getTrickplay(file: TrickplaySourceFile): Promise<TrickplayInfo> {
		if (
			STREAM_SHORTCUT.test(file.relativePath ?? '') ||
			file.mediaInfo?.containerFormat === 'strm'
		) {
			return buildBaseTrickplayInfo('unavailable', await this.settingsProvider(), null);
		}
		const settings = await this.settingsProvider();
		if (!settings.trickplayEnabled) {
			return this.baseInfo('disabled', settings, await this.resolveFacts(file));
		}

		const sourceKey = await this.sourceKey(file);
		if (!sourceKey) {
			return this.baseInfo('unavailable', settings, await this.resolveFacts(file));
		}

		const dir = this.dirFor(file.kind, file.fileId);
		const manifest = await this.manifestReady(dir, file, sourceKey, settings);
		if (manifest) return buildReadyTrickplayInfo(manifest);

		const key = this.keyFor(file.kind, file.fileId);
		if (this.jobs.has(key)) {
			return this.baseInfo('pending', settings, await this.resolveFacts(file));
		}
		const failure = this.failures.get(key);
		if (failure && this.now() - failure.at < FAILURE_COOLDOWN_MS) {
			return this.baseInfo('unavailable', settings, await this.resolveFacts(file));
		}

		const facts = await this.resolveFacts(file);
		if (facts.durationSec === null) {
			return this.baseInfo('unavailable', settings, facts);
		}
		void this.startJob(file, settings, facts, sourceKey, true).catch((error) => {
			logger.error(
				{ err: error instanceof Error ? error : undefined, fileId: file.fileId },
				'[Trickplay] Background generation failed unexpectedly'
			);
		});
		return this.baseInfo('pending', settings, facts);
	}

	/** Generate (or await the in-flight generation of) previews for one file. */
	async generate(
		file: TrickplaySourceFile,
		options: { force?: boolean } = {}
	): Promise<TrickplayJobResult> {
		if (
			STREAM_SHORTCUT.test(file.relativePath ?? '') ||
			file.mediaInfo?.containerFormat === 'strm'
		) {
			return { status: 'failed', error: 'Stream placeholders have no scrub previews' };
		}
		const settings = await this.settingsProvider();
		if (!settings.trickplayEnabled) return { status: 'disabled' };

		const sourceKey = await this.sourceKey(file);
		if (!sourceKey) return { status: 'failed', error: 'Source file is not accessible' };
		const dir = this.dirFor(file.kind, file.fileId);
		if (!options.force) {
			const manifest = await this.manifestReady(dir, file, sourceKey, settings);
			if (manifest) return { status: 'skipped' };
		}
		const facts = await this.resolveFacts(file);
		if (facts.durationSec === null) {
			return { status: 'failed', error: 'Could not determine the file duration' };
		}
		return this.startJob(file, settings, facts, sourceKey, false);
	}

	private startJob(
		file: TrickplaySourceFile,
		settings: PlaybackSettings,
		facts: TrickplayFacts,
		sourceKey: string,
		background: boolean
	): Promise<TrickplayJobResult> {
		const key = this.keyFor(file.kind, file.fileId);
		const existing = this.jobs.get(key);
		if (existing) return existing;

		const job = this.withSlot(() =>
			this.performGeneration(file, settings, facts, sourceKey)
		).finally(() => {
			this.jobs.delete(key);
		});
		this.jobs.set(key, job);
		if (background) {
			// The caller's result is the shared promise; avoid unhandled rejection
			// on the detached background path.
			void job.catch(() => undefined);
		}
		return job;
	}

	private async performGeneration(
		file: TrickplaySourceFile,
		settings: PlaybackSettings,
		facts: TrickplayFacts,
		sourceKey: string
	): Promise<TrickplayJobResult> {
		const key = this.keyFor(file.kind, file.fileId);
		const durationSec = facts.durationSec;
		if (durationSec === null) return { status: 'failed', error: 'Unknown duration' };

		const tileWidth = normalizeTileWidth(settings.trickplayWidth);
		const tileHeight = computeTileHeight(tileWidth, facts.videoWidth, facts.videoHeight);
		const finalDir = this.dirFor(file.kind, file.fileId);
		const parentDir = dirname(finalDir);
		const tmpDir = `${finalDir}.tmp-${randomUUID()}`;
		const tilesDir = `${tmpDir}.tiles`;
		try {
			await mkdir(parentDir, { recursive: true });
			await mkdir(tmpDir, { recursive: true });
			await mkdir(tilesDir, { recursive: true });

			// Pass 1: one frame per interval into numbered tiles. The container
			// duration cannot predict how many tiles come out: keyframe-only
			// decoding ends the fps filter at the last decoded keyframe, which
			// can stop a tile short of `ceil(duration / interval)`.
			const extractOutcome = await this.runFfmpeg(
				buildTrickplayExtractFfmpegArgs({
					sourcePath: file.absolutePath,
					tilesDir,
					videoStreamIndex: facts.videoStreamIndex,
					intervalSec: settings.trickplayIntervalSec,
					tileWidth,
					tileHeight
				}),
				this.ffmpegPath()
			);
			if (!extractOutcome.ok) {
				throw new Error(extractOutcome.error || 'ffmpeg trickplay sampling failed');
			}

			const tileIndexes = (await readdir(tilesDir))
				.map((name) => parseTrickplayTileIndex(name))
				.filter((index): index is number => index !== null)
				.sort((a, b) => a - b);
			if (tileIndexes.length === 0) {
				throw new Error('ffmpeg produced no preview frames');
			}
			const gapAt = tileIndexes.findIndex((index, position) => index !== position);
			if (gapAt >= 0) {
				throw new Error(`ffmpeg tile sequence has a gap at position ${gapAt}`);
			}

			const layout = buildTrickplaySheetLayout(tileIndexes.length);

			// Pass 2: tile the sampled frames into sprite sheets. The tile filter
			// flushes a partial final sheet at EOF, so the count is exact.
			const tileOutcome = await this.runFfmpeg(
				buildTrickplayTileFfmpegArgs({
					tilesDir,
					outDir: tmpDir,
					sheetCount: layout.sheets.length
				}),
				this.ffmpegPath()
			);
			if (!tileOutcome.ok) {
				throw new Error(tileOutcome.error || 'ffmpeg trickplay sheet tiling failed');
			}

			const actualIndexes = (await readdir(tmpDir))
				.map((name) => parseTrickplaySheetName(name))
				.filter((index): index is number => index !== null)
				.sort((a, b) => a - b);
			if (
				actualIndexes.length !== layout.sheets.length ||
				actualIndexes.some((index, position) => index !== position)
			) {
				throw new Error(
					`ffmpeg wrote ${actualIndexes.length} sprite sheet(s), expected ${layout.sheets.length}`
				);
			}

			const sheets: TrickplayManifestSheet[] = layout.sheets.map((sheet) => ({
				index: sheet.index,
				firstTile: sheet.firstTile,
				tileCount: sheet.tileCount,
				file: trickplayFrameFileName(sheet.index)
			}));
			const manifest: TrickplayManifest = {
				version: TRICKPLAY_MANIFEST_VERSION,
				kind: file.kind,
				fileId: file.fileId,
				sourceKey,
				intervalSec: settings.trickplayIntervalSec,
				tileWidth,
				tileHeight,
				columns: TRICKPLAY_COLUMNS,
				rows: TRICKPLAY_ROWS,
				tileCount: layout.tileCount,
				durationSec,
				sheets,
				generatedAt: new Date(this.now()).toISOString()
			};
			await rm(tilesDir, { recursive: true, force: true });
			await writeFile(join(tmpDir, MANIFEST_NAME), JSON.stringify(manifest));
			await rm(finalDir, { recursive: true, force: true });
			await rename(tmpDir, finalDir);
			this.failures.delete(key);
			logger.info(
				{
					fileId: file.fileId,
					kind: file.kind,
					tileCount: layout.tileCount,
					sheets: layout.sheets.length,
					intervalSec: settings.trickplayIntervalSec
				},
				'[Trickplay] Generated scrub previews'
			);
			return { status: 'ready' };
		} catch (error) {
			await Promise.all([
				rm(tilesDir, { recursive: true, force: true }).catch(() => undefined),
				rm(tmpDir, { recursive: true, force: true }).catch(() => undefined)
			]);
			const message = error instanceof Error ? error.message : String(error);
			this.failures.set(key, { at: this.now(), error: message });
			logger.error(
				{ err: error instanceof Error ? error : undefined, fileId: file.fileId, kind: file.kind },
				'[Trickplay] Generation failed'
			);
			return { status: 'failed', error: message };
		}
	}

	/** Read one sprite sheet if the manifest lists it; null when missing/unknown. */
	async readSheet(
		kind: 'movie' | 'episode',
		fileId: string,
		sheetName: string
	): Promise<Buffer | null> {
		if (!isValidFileId(fileId) || parseTrickplaySheetName(sheetName) === null) return null;
		const dir = this.dirFor(kind, fileId);
		const manifest = await this.readManifest(dir);
		if (!manifest || !manifest.sheets.some((sheet) => sheet.file === sheetName)) return null;
		try {
			return await readFile(join(dir, sheetName));
		} catch {
			return null;
		}
	}

	/** Test/diagnostic helper: forget cached failure marks. */
	clearFailures(): void {
		this.failures.clear();
	}

	isGenerating(kind: 'movie' | 'episode', fileId: string): boolean {
		return this.jobs.has(this.keyFor(kind, fileId));
	}
}

let singleton: TrickplayService | null = null;

export function getTrickplayService(): TrickplayService {
	singleton ??= new TrickplayService();
	return singleton;
}

/** Replace the singleton (tests). */
export function setTrickplayService(service: TrickplayService | undefined): void {
	singleton = service ?? null;
}

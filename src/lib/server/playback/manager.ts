/**
 * Playback session manager.
 *
 * Owns every playback session: metadata, the optional ffmpeg job writing fMP4
 * HLS into `<tempRoot>/<sessionId>/`, playlist/segment waiting for the HLS
 * routes, subtitle sidecars and idle cleanup. One composition point - routes
 * stay thin.
 *
 * Lifecycle: create -> (spawn ffmpeg) -> playlist/segments served while the
 * job runs -> playlist ends with #EXT-X-ENDLIST -> session idles out after
 * `idleTimeoutSec` without a request (or is stopped explicitly), which kills
 * the process and removes the session directory.
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { mkdir, readdir, readFile, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import type { PlaybackDecision } from '#lib/types/playback.js';
import type { PlaybackSettings } from '#lib/validation/schemas.js';
import { createChildLogger } from '#lib/logging/index.js';
import {
	getPlaybackSettings,
	resolveEmbeddedSubtitleRoot,
	resolveTranscodeRoot
} from '#lib/server/settings/playback.js';
import { EmbeddedSubtitleStore } from './embedded-subtitle-store.js';
import { getFfmpegCapabilities, getFfmpegPath } from './ffmpeg.js';
import { nextAcceleration, resolveTranscodeAcceleration } from './hardware-accel.js';
import { isHdr10 } from './vaapi.js';
import {
	buildFfmpegArgs,
	INIT_SEGMENT_NAME,
	isLowSegmentFileName,
	isSegmentFileName,
	LOW_INIT_SEGMENT_NAME,
	LOW_PLAYLIST_NAME,
	LOW_SEGMENT_PREFIX,
	LOW_VARIANT_HEIGHT,
	MASTER_PLAYLIST_NAME,
	parseSegmentIndex,
	PLAYLIST_NAME,
	type VideoAcceleration
} from './recipe.js';
import { buildSessionVodPlaylist } from './session-playlist.js';
import {
	REMUX_SEGMENT_DURATION_SEC,
	renderMasterPlaylist,
	renderVodPlaylist,
	segmentDurationSecFor
} from './vod-playlist.js';
import {
	countPlaylistSegments,
	maxAheadSegments,
	SEGMENT_BACKLOG,
	segmentsToPrune,
	throttleAction
} from './throttle.js';
import { shiftWebVtt } from './webvtt.js';

const logger = createChildLogger({ module: 'PlaybackManager', logDomain: 'streams' });

export const STREAM_WAIT_TIMEOUT_MS = 30_000;
const STDERR_LINES = 40;
const FILE_POLL_MS = 100;

export type PlaybackSessionStatus =
	'idle' | 'starting' | 'running' | 'ended' | 'failed' | 'stopped';

export interface PlaybackSessionInfo {
	id: string;
	userId: string;
	kind: 'movie' | 'episode';
	fileId: string;
	method: 'direct' | 'remux' | 'transcode';
	startPositionSec: number;
	durationSec: number | null;
	status: PlaybackSessionStatus;
	error: string | null;
	createdAt: number;
	lastAccessAt: number;
	/** HLS playlist the client should load: `main.m3u8` or ladder `master.m3u8`. */
	playlistName?: string;
}

interface SessionRecord extends PlaybackSessionInfo {
	sourcePath: string;
	plan: PlaybackDecision;
	workDir: string;
	child: ChildProcess | null;
	stderr: string[];
	subtitleIndexes: Set<number>;
	textSubtitleIndexes: number[];
	/** Tracks that could not be converted, with the reason: not tried twice in a session. */
	failedSubtitles: Map<number, string>;
	/** Encode-ahead budget snapshot (0 = unlimited) and the segment length it is divided by. */
	maxEncodeAheadSec: number;
	segmentDurationSec: number;
	/** Highest segment index the client has requested; drives throttling + pruning. */
	lastRequestedSegment: number;
	/** Segments below this index were pruned from the work dir. */
	pruneFloor: number;
	pausedForThrottle: boolean;
	/** VOD playlist served to the client (ffmpeg's own EVENT playlist is internal). */
	vodPlaylist: string | null;
	/** Adaptive ladder: second 720p rendition + master playlist. */
	ladder: boolean;
	vodLowPlaylist: string | null;
	masterPlaylist: string | null;
}

function segmentIndexFor(fileName: string): number | null {
	if (!isSegmentFileName(fileName)) return null;
	return parseSegmentIndex(fileName);
}

function segmentFileNameFor(index: number): string {
	return `seg_${String(index).padStart(5, '0')}.m4s`;
}

function lowSegmentFileNameFor(index: number): string {
	return `${LOW_SEGMENT_PREFIX}${String(index).padStart(5, '0')}.m4s`;
}

export interface CreateSessionInput {
	userId: string;
	kind: 'movie' | 'episode';
	fileId: string;
	sourcePath: string;
	decision: PlaybackDecision;
	videoStreamIndex: number;
	fps?: number;
	/** File time of the session's first frame (reported to the client, shifts sidecars). */
	startPositionSec: number;
	/** ffmpeg `-ss` value when it must differ from `startPositionSec` (remux keyframe cushion). */
	seekPositionSec?: number;
	durationSec: number | null;
	/** Bits per second of the whole source file, which sizes remux segments. */
	bitrate?: number;
	/** Absolute subtitle stream indexes declared for this file (sidecar allow-list). */
	subtitleStreamIndexes: number[];
	/** The text ones among them, converted together when one is requested. */
	textSubtitleStreamIndexes?: number[];
	/** Source video dimensions, used for the adaptive ladder decision and master playlist. */
	videoWidth?: number;
	videoHeight?: number;
	/** Source HDR format, such as `HDR10`; absent = SDR. */
	videoHdr?: string;
}

export type CreateSessionFailureCode =
	| 'PLAYBACK_DISABLED'
	| 'TRANSCODE_BUSY'
	| 'TRANSCODE_UNAVAILABLE'
	| 'TRANSCODE_FAILED'
	| 'NO_MEDIA_INFO';

export type CreateSessionResult =
	| { ok: true; session: PlaybackSessionInfo }
	| { ok: false; status: number; code: CreateSessionFailureCode; error: string };

export type StopSessionResult = 'stopped' | 'missing' | 'forbidden';

export type WaitFailureCode =
	'SESSION_NOT_FOUND' | 'NOT_AN_HLS_SESSION' | 'TRANSCODE_FAILED' | 'SEGMENT_NOT_FOUND' | 'TIMEOUT';

export type PlaylistResult =
	{ ok: true; text: string } | { ok: false; status: number; code: WaitFailureCode; error: string };

export type FileResult =
	| { ok: true; filePath: string }
	| { ok: false; status: number; code: WaitFailureCode; error: string };

export type SubtitleResult =
	| { ok: true; text: string }
	| {
			ok: false;
			status: number;
			code: 'SESSION_NOT_FOUND' | 'SUBTITLE_UNAVAILABLE' | 'SUBTITLE_NOT_FOUND';
			error: string;
	  };

export interface PlaybackManagerOptions {
	now?: () => number;
	/** ms between idle sweeps; 0 disables the timer (tests) */
	sweepIntervalMs?: number;
	/** ms between encode-ahead throttle checks; 0 disables the timer (tests) */
	throttleIntervalMs?: number;
	settingsProvider?: () => Promise<PlaybackSettings>;
	ffmpegPath?: () => string;
	/** Where converted embedded subtitles are kept (tests) */
	subtitleRoot?: () => string;
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

type WaitFailure = { status: number; code: WaitFailureCode; error: string };

function failure(code: WaitFailureCode, error: string): WaitFailure {
	const status =
		code === 'TRANSCODE_FAILED'
			? 502
			: code === 'TIMEOUT'
				? 504
				: code === 'SESSION_NOT_FOUND' || code === 'SEGMENT_NOT_FOUND'
					? 404
					: 409;
	return { status, code, error };
}

export class PlaybackManager {
	private readonly sessions = new Map<string, SessionRecord>();
	private readonly now: () => number;
	private readonly settingsProvider: () => Promise<PlaybackSettings>;
	private readonly ffmpegPath: () => string;
	private readonly subtitles: EmbeddedSubtitleStore;
	private readonly sweepTimer: NodeJS.Timeout | null = null;
	private readonly throttleTimer: NodeJS.Timeout | null = null;
	private startupSweepPromise: Promise<void> | null = null;
	/** Slots reserved by a createSession call that is still doing async setup. */
	/** Slots taken by starts that are still preparing their session. */
	private readonly reservations = new Set<{ userId: string; released: Promise<void> }>();
	/** Each user's most recent start, which makes the ones still waiting obsolete. */
	private readonly latestStart = new Map<string, symbol>();

	constructor(options: PlaybackManagerOptions = {}) {
		this.now = options.now ?? (() => Date.now());
		this.settingsProvider = options.settingsProvider ?? getPlaybackSettings;
		this.ffmpegPath = options.ffmpegPath ?? getFfmpegPath;
		this.subtitles = new EmbeddedSubtitleStore(options.subtitleRoot ?? resolveEmbeddedSubtitleRoot);
		const sweepIntervalMs = options.sweepIntervalMs ?? 15_000;
		if (sweepIntervalMs > 0) {
			this.sweepTimer = setInterval(() => {
				void this.sweep();
			}, sweepIntervalMs);
			this.sweepTimer.unref();
		}
		const throttleIntervalMs = options.throttleIntervalMs ?? 1000;
		if (throttleIntervalMs > 0) {
			this.throttleTimer = setInterval(() => {
				for (const session of this.sessions.values()) {
					void this.evaluateThrottle(session);
				}
			}, throttleIntervalMs);
			this.throttleTimer.unref();
		}
	}

	private toInfo(session: SessionRecord): PlaybackSessionInfo {
		return {
			id: session.id,
			userId: session.userId,
			kind: session.kind,
			fileId: session.fileId,
			method: session.method,
			startPositionSec: session.startPositionSec,
			durationSec: session.durationSec,
			status: session.status,
			error: session.error,
			createdAt: session.createdAt,
			lastAccessAt: session.lastAccessAt,
			playlistName: session.playlistName ?? PLAYLIST_NAME
		};
	}

	private takenSlots(): number {
		return this.activeJobCount() + this.reservations.size;
	}

	private activeJobCount(): number {
		let count = 0;
		for (const session of this.sessions.values()) {
			if (session.method === 'direct') continue;
			if (session.status === 'starting' || session.status === 'running') count += 1;
		}
		return count;
	}

	/** Number of sessions with a live encode job (diagnostics + tests). */
	jobCount(): number {
		return this.activeJobCount();
	}

	/** Total tracked sessions including direct ones (diagnostics + tests). */
	sessionCount(): number {
		return this.sessions.size;
	}

	get(id: string): PlaybackSessionInfo | null {
		const session = this.sessions.get(id);
		return session ? this.toInfo(session) : null;
	}

	/** Every tracked session, newest first (admin diagnostics / active list). */
	listSessions(): PlaybackSessionInfo[] {
		return [...this.sessions.values()]
			.map((session) => this.toInfo(session))
			.sort((a, b) => b.createdAt - a.createdAt);
	}

	touch(id: string): void {
		const session = this.sessions.get(id);
		if (session) session.lastAccessAt = this.now();
	}

	/**
	 * Refresh the idle clock for an active direct-play session serving this
	 * library file. Direct play never polls the HLS session routes, so without
	 * this the idle sweep removed a playing session's subtitle sidecars.
	 */
	touchDirect(kind: 'movie' | 'episode', fileId: string, userId?: string | null): void {
		let newest: SessionRecord | null = null;
		for (const session of this.sessions.values()) {
			if (session.method !== 'direct' || session.kind !== kind || session.fileId !== fileId) {
				continue;
			}
			if (userId && session.userId !== userId) continue;
			if (!newest || session.lastAccessAt >= newest.lastAccessAt) newest = session;
		}
		if (newest) newest.lastAccessAt = this.now();
	}

	// -------------------------------------------------------------------------
	// Session creation
	// -------------------------------------------------------------------------

	async createSession(input: CreateSessionInput): Promise<CreateSessionResult> {
		const settings = await this.settingsProvider();
		const method = input.decision.method;

		if (method !== 'direct') {
			if (!settings.enabled) {
				return {
					ok: false,
					status: 503,
					code: 'PLAYBACK_DISABLED',
					error: 'Transcoding is disabled in server settings'
				};
			}
			const capabilities = await getFfmpegCapabilities();
			if (!capabilities.available) {
				return {
					ok: false,
					status: 503,
					code: 'TRANSCODE_UNAVAILABLE',
					error: 'ffmpeg is not available on this server'
				};
			}
			await this.ensureStartupSweep(settings);
			// The caller's own previous job (e.g. a seek that did not stop first)
			// must not count against the limit.
			const start = Symbol();
			this.latestStart.set(input.userId, start);
			await this.evictOwnActiveJobs(input.userId, settings.maxConcurrentJobs);
			// Neither must one that is still being prepared: it cannot be ended yet,
			// so wait until it can. Only the latest start goes on from there.
			while (this.takenSlots() >= settings.maxConcurrentJobs) {
				const own = [...this.reservations].find((entry) => entry.userId === input.userId);
				if (!own) break;
				await own.released;
				if (this.latestStart.get(input.userId) !== start) break;
				await this.evictOwnActiveJobs(input.userId, settings.maxConcurrentJobs);
			}
			// Slot admission and reservation are one synchronous step: no await
			// between the count and the increment, so concurrent starts cannot
			// both pass the limit while the first is still probing/building its
			// playlist. The reservation is released the moment the session
			// enters the map (or on any early return/throw).
			if (this.takenSlots() >= settings.maxConcurrentJobs) {
				return {
					ok: false,
					status: 429,
					code: 'TRANSCODE_BUSY',
					error: `All ${settings.maxConcurrentJobs} transcoder slot(s) are in use; try again shortly`
				};
			}
			const { promise: released, resolve: release } = Promise.withResolvers<void>();
			const reservation = { userId: input.userId, released };
			this.reservations.add(reservation);
			const releaseSlot = () => {
				this.reservations.delete(reservation);
				release();
			};
			try {
				return await this.createSessionBody(input, settings, method, releaseSlot);
			} finally {
				releaseSlot();
			}
		}

		return this.createSessionBody(input, settings, method, () => {});
	}

	private async createSessionBody(
		input: CreateSessionInput,
		settings: PlaybackSettings,
		method: PlaybackDecision['method'],
		onSessionAdmitted: () => void
	): Promise<CreateSessionResult> {
		await this.ensureStartupSweep(settings);

		const sessionStart = method === 'direct' ? 0 : input.startPositionSec;
		let acceleration: VideoAcceleration | null = null;
		if (method === 'transcode') {
			acceleration = await resolveTranscodeAcceleration(this.ffmpegPath(), {
				mode: settings.transcodeAcceleration ?? 'auto',
				gpuIndex: settings.transcodeGpuIndex ?? 0,
				vaapiDevice: settings.transcodeVaapiDevice
			});
			if (acceleration?.encoder === 'vaapi') {
				const tonemap =
					acceleration.tonemap && input.decision.video.hdrToSdr && isHdr10(input.videoHdr);
				acceleration = { ...acceleration, tonemap };
			}
			if (acceleration) {
				logger.debug(
					{ acceleration, fileId: input.fileId },
					'Playback job uses a hardware encoder'
				);
			}
		}

		const segmentDurationSec = segmentDurationSecFor(
			method === 'transcode' ? 'transcode' : 'remux',
			input.bitrate
		);
		let vodPlaylist: string | null = null;
		let exactFps: number | null = null;
		let vodLowPlaylist: string | null = null;
		let masterPlaylist: string | null = null;
		let ladder = false;
		if (method !== 'direct') {
			const plan = await buildSessionVodPlaylist({
				sourcePath: input.sourcePath,
				method,
				startPositionSec: sessionStart,
				durationSec: input.durationSec ?? 0,
				fps: input.fps,
				segmentDurationSec
			});
			if (!plan) {
				return {
					ok: false,
					status: 409,
					code: 'NO_MEDIA_INFO',
					error: 'Could not build the playback playlist for this file'
				};
			}
			vodPlaylist = plan.playlist;
			exactFps = plan.exactFps;
			if (method === 'transcode') {
				const adaptiveSetting = settings.adaptiveBitrate ?? 'auto';
				const highHeight = input.decision.video.scale?.height ?? input.videoHeight ?? 0;
				const highWidth = input.decision.video.scale?.width ?? input.videoWidth ?? 0;
				// Two sizes would convert the HDR twice, on the processor.
				const slowHdr =
					acceleration?.encoder === 'vaapi' &&
					input.decision.video.hdrToSdr &&
					!acceleration.tonemap;
				const ladderAllowed =
					adaptiveSetting === 'on' ||
					(adaptiveSetting === 'auto' && acceleration !== null && !slowHdr);
				ladder =
					ladderAllowed &&
					input.decision.subtitle.delivery !== 'burn-in' &&
					highHeight > LOW_VARIANT_HEIGHT;
				if (ladder) {
					vodLowPlaylist = renderVodPlaylist(plan.durationsSec, {
						initName: LOW_INIT_SEGMENT_NAME,
						segmentPrefix: LOW_SEGMENT_PREFIX
					});
					const lowWidth =
						highWidth > 0 && highHeight > 0
							? Math.max(2, Math.round((highWidth * LOW_VARIANT_HEIGHT) / highHeight / 2) * 2)
							: undefined;
					// hls.js uses BANDWIDTH as an estimate, not a cap: keep it realistic
					// (profile max bitrates can be far above the actual stream).
					const highBandwidth = input.decision.video.maxBitrate
						? Math.min(8_000_000, Math.max(4_000_000, Math.round(input.decision.video.maxBitrate)))
						: 8_000_000;
					masterPlaylist = renderMasterPlaylist([
						{
							uri: PLAYLIST_NAME,
							bandwidth: highBandwidth,
							width: highWidth > 0 ? highWidth : undefined,
							height: highHeight > 0 ? highHeight : undefined
						},
						{
							uri: LOW_PLAYLIST_NAME,
							bandwidth: 2_500_000,
							width: lowWidth,
							height: LOW_VARIANT_HEIGHT
						}
					]);
					if (!vodLowPlaylist || !masterPlaylist) ladder = false;
				}
			}
		}

		const id = `pb_${randomUUID()}`;
		const workDir = join(resolveTranscodeRoot(settings), id);
		const createdAt = this.now();
		const session: SessionRecord = {
			id,
			userId: input.userId,
			kind: input.kind,
			fileId: input.fileId,
			method,
			startPositionSec: method === 'direct' ? 0 : input.startPositionSec,
			durationSec: input.durationSec,
			status: method === 'direct' ? 'idle' : 'starting',
			error: null,
			createdAt,
			lastAccessAt: createdAt,
			sourcePath: input.sourcePath,
			plan: input.decision,
			workDir,
			child: null,
			stderr: [],
			subtitleIndexes: new Set(input.subtitleStreamIndexes),
			textSubtitleIndexes: input.textSubtitleStreamIndexes ?? [],
			failedSubtitles: new Map(),
			maxEncodeAheadSec: settings.maxEncodeAheadSec ?? 0,
			segmentDurationSec,
			lastRequestedSegment: 0,
			pruneFloor: 0,
			pausedForThrottle: false,
			vodPlaylist,
			ladder,
			vodLowPlaylist,
			masterPlaylist,
			playlistName: ladder ? MASTER_PLAYLIST_NAME : PLAYLIST_NAME
		};
		this.sessions.set(id, session);
		onSessionAdmitted();

		if (method === 'direct') {
			return { ok: true, session: this.toInfo(session) };
		}

		try {
			await mkdir(workDir, { recursive: true });
		} catch (error) {
			this.sessions.delete(id);
			return {
				ok: false,
				status: 503,
				code: 'TRANSCODE_FAILED',
				error: error instanceof Error ? error.message : 'failed to create session directory'
			};
		}

		const threads =
			settings.threadsPerJob > 0
				? settings.threadsPerJob
				: Math.max(
						1,
						Math.floor(os.availableParallelism() / Math.max(1, settings.maxConcurrentJobs))
					);

		const startJob = (using: VideoAcceleration | null): void => {
			const args = buildFfmpegArgs({
				sourcePath: input.sourcePath,
				decision: input.decision,
				streams: {
					videoIndex: input.videoStreamIndex,
					audioIndex: input.decision.audio.trackIndex,
					burnInSubtitleIndex:
						input.decision.subtitle.delivery === 'burn-in'
							? input.decision.subtitle.trackIndex
							: null
				},
				startSec: input.seekPositionSec ?? input.startPositionSec,
				workDir,
				segmentDurationSec,
				threads,
				fps: exactFps ?? input.fps,
				videoWidth: input.videoWidth,
				videoHeight: input.videoHeight,
				acceleration: using,
				ladder
			});
			const child = spawn(this.ffmpegPath(), args, { stdio: ['ignore', 'ignore', 'pipe'] });
			session.child = child;
			session.status = 'running';
			this.attachJobListeners(session, child, () => {
				const next = nextAcceleration(using);
				if (next === undefined) return false;
				logger.warn(
					{ sessionId: id, failed: using, next, stderr: session.stderr.slice(-5) },
					'The graphics card could not convert this file; trying without it'
				);
				session.stderr = [];
				try {
					startJob(next);
				} catch {
					return false;
				}
				return true;
			});
		};

		try {
			startJob(acceleration);
		} catch (error) {
			this.sessions.delete(id);
			await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
			return {
				ok: false,
				status: 503,
				code: 'TRANSCODE_UNAVAILABLE',
				error: error instanceof Error ? error.message : 'failed to spawn ffmpeg'
			};
		}

		logger.debug(
			{ sessionId: id, method, startSec: session.startPositionSec, fileId: input.fileId },
			'Playback job started'
		);

		return { ok: true, session: this.toInfo(session) };
	}

	/** `retry` starts another job for the session, or returns false when none is left to try. */
	private attachJobListeners(
		session: SessionRecord,
		child: ChildProcess,
		retry: () => boolean
	): void {
		let buffer = '';
		if (child.stderr) {
			child.stderr.setEncoding('utf8');
			child.stderr.on('data', (chunk: string) => {
				buffer += chunk;
				const lines = buffer.split('\n');
				buffer = lines.pop() ?? '';
				for (const raw of lines) {
					const line = raw.trim();
					if (!line) continue;
					session.stderr.push(line.slice(0, 500));
					if (session.stderr.length > STDERR_LINES) session.stderr.shift();
				}
			});
		}

		child.on('error', (error: Error) => {
			if (session.status === 'stopped') return;
			session.status = 'failed';
			session.error = `ffmpeg failed to start: ${error.message}`;
			session.child = null;
			session.pausedForThrottle = false;
			logger.error({ sessionId: session.id, err: error }, 'Playback ffmpeg spawn error');
		});

		child.on('close', (code, signal) => {
			if (session.child === child) session.child = null;
			session.pausedForThrottle = false;
			if (session.status === 'stopped') return;
			if (code === 0) {
				session.status = 'ended';
				session.error = null;
				logger.debug({ sessionId: session.id, method: session.method }, 'Playback job finished');
				return;
			}
			void this.readPlaylistText(session).then((playlist) => {
				if (session.status === 'stopped') return;
				// Nothing has reached the client yet, so another way can take over. A job
				// that was killed says nothing about the film.
				const killed = signal === 'SIGTERM' || signal === 'SIGKILL' || signal === 'SIGINT';
				if (!killed && playlist === null && retry()) return;
				session.status = 'failed';
				const last = session.stderr[session.stderr.length - 1];
				const signalNote = signal ? ` (${signal})` : '';
				session.error = last || `ffmpeg exited with code ${code ?? 'null'}${signalNote}`;
				logger.warn(
					{ sessionId: session.id, code, signal, stderr: session.stderr.slice(-5) },
					'Playback job failed'
				);
			});
		});
	}

	private ensureStartupSweep(settings: PlaybackSettings): Promise<void> {
		if (!this.startupSweepPromise) {
			// Share the in-flight sweep: a concurrent createSession must wait for
			// it instead of racing an rm against its own new session directory.
			this.startupSweepPromise = (async () => {
				const root = resolveTranscodeRoot(settings);
				// Only remove directories this manager created (`pb_<uuid>`); the
				// configured temp root may be shared with other files.
				try {
					const entries = await readdir(root);
					for (const entry of entries) {
						if (!entry.startsWith('pb_')) continue;
						await rm(join(root, entry), { recursive: true, force: true });
					}
				} catch {
					// Directory does not exist yet - nothing to sweep.
				}
			})();
		}
		return this.startupSweepPromise;
	}

	private async evictOwnActiveJobs(userId: string, maxConcurrentJobs: number): Promise<void> {
		while (this.takenSlots() >= maxConcurrentJobs) {
			let oldest: SessionRecord | null = null;
			for (const session of this.sessions.values()) {
				if (session.userId !== userId) continue;
				if (session.method === 'direct') continue;
				if (session.status !== 'starting' && session.status !== 'running') continue;
				if (oldest === null || session.createdAt < oldest.createdAt) oldest = session;
			}
			if (oldest === null) return;
			await this.destroySession(oldest);
		}
	}

	// -------------------------------------------------------------------------
	// Stop / cleanup
	// -------------------------------------------------------------------------

	async stop(id: string, userId?: string): Promise<StopSessionResult> {
		const session = this.sessions.get(id);
		if (!session) return 'missing';
		if (userId !== undefined && session.userId !== userId) return 'forbidden';
		await this.destroySession(session);
		return 'stopped';
	}

	/**
	 * Terminate the ffmpeg job (SIGTERM, then SIGKILL) and wait for it to exit.
	 * The caller deletes the session directory afterwards, so waiting here is
	 * what stops a dying encode from recreating files inside a half-removed dir.
	 */
	private stopChild(session: SessionRecord): Promise<void> {
		const child = session.child;
		session.child = null;
		if (!child) return Promise.resolve();
		if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
		if (session.pausedForThrottle) {
			// A SIGSTOPped process cannot handle SIGTERM until it runs again.
			session.pausedForThrottle = false;
			try {
				child.kill('SIGCONT');
			} catch {
				// already gone
			}
		}
		return new Promise((resolve) => {
			let settled = false;
			const timers: NodeJS.Timeout[] = [];
			const finish = () => {
				if (settled) return;
				settled = true;
				for (const timer of timers) clearTimeout(timer);
				resolve();
			};
			child.once('exit', finish);
			child.once('error', finish);
			const killTimer = setTimeout(() => {
				try {
					child.kill('SIGKILL');
				} catch {
					// already gone
				}
			}, 1000);
			const giveUpTimer = setTimeout(finish, 2500);
			killTimer.unref();
			giveUpTimer.unref();
			timers.push(killTimer, giveUpTimer);
			try {
				child.kill('SIGTERM');
			} catch {
				finish();
			}
		});
	}

	private async removeWorkDir(workDir: string): Promise<void> {
		for (let attempt = 0; attempt < 3; attempt += 1) {
			try {
				await rm(workDir, { recursive: true, force: true, maxRetries: 2, retryDelay: 50 });
			} catch {
				// retry below if the directory is still there
			}
			try {
				await stat(workDir);
			} catch {
				return;
			}
			await sleep(50);
		}
	}

	private async destroySession(session: SessionRecord): Promise<void> {
		if (!this.sessions.has(session.id)) return;
		this.sessions.delete(session.id);
		session.status = 'stopped';
		this.subtitles.release(session.id);
		await this.stopChild(session);
		await this.removeWorkDir(session.workDir);
	}

	private async sweep(): Promise<void> {
		let timeoutMs = 60_000;
		try {
			const settings = await this.settingsProvider();
			timeoutMs = settings.idleTimeoutSec * 1000;
		} catch {
			// keep default
		}
		const now = this.now();
		for (const session of [...this.sessions.values()]) {
			if (now - session.lastAccessAt > timeoutMs) {
				await this.destroySession(session);
			}
		}
	}

	/** Kill every session and clear the registry (tests + shutdown). */
	async clear(): Promise<void> {
		for (const session of [...this.sessions.values()]) {
			await this.destroySession(session);
		}
		await this.subtitles.clear();
		if (this.sweepTimer) clearInterval(this.sweepTimer);
		if (this.throttleTimer) clearInterval(this.throttleTimer);
	}

	// -------------------------------------------------------------------------
	// Encode-ahead throttling + segment pruning
	// -------------------------------------------------------------------------

	/** Whether the session's encoder is currently SIGSTOPped by throttling (diagnostics + tests). */
	isJobPaused(id: string): boolean {
		return this.sessions.get(id)?.pausedForThrottle === true;
	}

	private setJobPaused(session: SessionRecord, pause: boolean): void {
		const child = session.child;
		if (!child) return;
		if (pause === session.pausedForThrottle) return;
		try {
			child.kill(pause ? 'SIGSTOP' : 'SIGCONT');
			session.pausedForThrottle = pause;
		} catch {
			// process already gone; close handler clears the flag
		}
	}

	private async evaluateThrottle(session: SessionRecord): Promise<void> {
		if (!session.child || session.status !== 'running') return;
		const limit = maxAheadSegments(session.maxEncodeAheadSec, session.segmentDurationSec);
		if (limit <= 0) {
			this.setJobPaused(session, false);
			return;
		}
		const text = await this.readPlaylistText(session);
		const produced = text ? countPlaylistSegments(text, isSegmentFileName) : 0;
		const action = throttleAction({
			producedSegments: produced,
			lastRequestedSegment: session.lastRequestedSegment,
			maxAheadSegments: limit
		});
		this.setJobPaused(session, action === 'pause');
	}

	// -------------------------------------------------------------------------
	// HLS delivery
	// -------------------------------------------------------------------------

	private waitFailureFor(session: SessionRecord, fileName: string): WaitFailure | null {
		if (session.status === 'failed') {
			return failure('TRANSCODE_FAILED', session.error ?? 'Transcode failed');
		}
		if (session.status === 'ended') {
			return failure('SEGMENT_NOT_FOUND', `${fileName} was not produced`);
		}
		if (session.status === 'stopped') {
			return failure('SESSION_NOT_FOUND', 'Session stopped');
		}
		return null;
	}

	private async readPlaylistText(
		session: SessionRecord,
		playlistName: string = PLAYLIST_NAME
	): Promise<string | null> {
		const playlistPath = join(session.workDir, playlistName);
		let text: string;
		try {
			text = await readFile(playlistPath, 'utf8');
		} catch {
			return null;
		}
		if (!text.startsWith('#EXTM3U')) return null;
		if (!text.endsWith('\n')) return null;
		return text;
	}

	/** Wait until ffmpeg has written the playlist, then return its text. */
	async waitForPlaylist(id: string, timeoutMs = STREAM_WAIT_TIMEOUT_MS): Promise<PlaylistResult> {
		const session = this.sessions.get(id);
		if (!session) {
			return { ok: false, ...failure('SESSION_NOT_FOUND', 'Session not found') };
		}
		if (session.method === 'direct') {
			return {
				ok: false,
				...failure('NOT_AN_HLS_SESSION', 'Direct-play sessions have no playlist')
			};
		}
		const deadline = this.now() + timeoutMs;
		for (;;) {
			// A wait is active use: keep the idle sweep from destroying a
			// session whose client is blocked waiting for its first segment.
			session.lastAccessAt = this.now();
			const text = await this.readPlaylistText(session);
			if (text !== null) {
				const lowReady =
					!session.ladder || (await this.readPlaylistText(session, LOW_PLAYLIST_NAME)) !== null;
				if (lowReady) {
					void this.evaluateThrottle(session);
					return { ok: true, text };
				}
			}
			const failed = this.waitFailureFor(session, PLAYLIST_NAME);
			if (failed !== null) return { ok: false, ...failed };
			if (this.now() > deadline) {
				return { ok: false, ...failure('TIMEOUT', 'Timed out waiting for the playlist') };
			}
			await sleep(FILE_POLL_MS);
		}
	}

	/**
	 * The client-facing VOD playlist for a session. Call `waitForPlaylist` first
	 * so ffmpeg has started and any early failure is reported; the returned text
	 * is static for the life of the session. Supports the main rendition, the
	 * ladder's 720p rendition and the ladder master playlist.
	 */
	getVodPlaylist(
		id: string,
		fileName: string = PLAYLIST_NAME
	): { ok: true; text: string } | { ok: false; error: string; code: string; status: number } {
		const session = this.sessions.get(id);
		if (!session) {
			return {
				ok: false,
				error: 'Playback session not found',
				code: 'SESSION_NOT_FOUND',
				status: 404
			};
		}
		if (session.method === 'direct') {
			return {
				ok: false,
				error: 'Direct-play sessions have no playlist',
				code: 'NOT_AN_HLS_SESSION',
				status: 400
			};
		}
		if (fileName === MASTER_PLAYLIST_NAME) {
			if (!session.ladder || !session.masterPlaylist) {
				return {
					ok: false,
					error: 'This session has no adaptive ladder',
					code: 'PLAYLIST_NOT_FOUND',
					status: 404
				};
			}
			return { ok: true, text: session.masterPlaylist };
		}
		if (fileName === LOW_PLAYLIST_NAME) {
			if (!session.ladder || !session.vodLowPlaylist) {
				return {
					ok: false,
					error: 'This session has no 720p rendition',
					code: 'PLAYLIST_NOT_FOUND',
					status: 404
				};
			}
			return { ok: true, text: session.vodLowPlaylist };
		}
		if (fileName !== PLAYLIST_NAME) {
			return {
				ok: false,
				error: 'Unknown playlist',
				code: 'PLAYLIST_NOT_FOUND',
				status: 404
			};
		}
		if (!session.vodPlaylist) {
			return {
				ok: false,
				error: 'Playlist is not ready',
				code: 'PLAYLIST_NOT_READY',
				status: 503
			};
		}
		return { ok: true, text: session.vodPlaylist };
	}

	private playlistListsSegment(text: string, fileName: string): boolean {
		return text.split('\n').some((line) => line.trim() === fileName);
	}

	/**
	 * Wait until ffmpeg has closed `fileName` and listed it in the playlist.
	 * The playlist only mentions a segment after ffmpeg finished writing it,
	 * so its presence proves the segment file is complete.
	 */
	async waitForSegment(
		id: string,
		fileName: string,
		timeoutMs = STREAM_WAIT_TIMEOUT_MS
	): Promise<FileResult> {
		const session = this.sessions.get(id);
		if (!session) {
			return { ok: false, ...failure('SESSION_NOT_FOUND', 'Session not found') };
		}
		if (session.method === 'direct') {
			return {
				ok: false,
				...failure('NOT_AN_HLS_SESSION', 'Direct-play sessions have no segments')
			};
		}
		if (isLowSegmentFileName(fileName) && !session.ladder) {
			return {
				ok: false,
				...failure('SEGMENT_NOT_FOUND', `${fileName} is not part of this session`)
			};
		}
		const requestedIndex = segmentIndexFor(fileName);
		if (requestedIndex !== null && requestedIndex < session.pruneFloor) {
			return { ok: false, ...failure('SEGMENT_NOT_FOUND', `${fileName} was pruned`) };
		}
		const playlistName = isLowSegmentFileName(fileName) ? LOW_PLAYLIST_NAME : PLAYLIST_NAME;
		const deadline = this.now() + timeoutMs;
		for (;;) {
			session.lastAccessAt = this.now();
			const text = await this.readPlaylistText(session, playlistName);
			if (text !== null && this.playlistListsSegment(text, fileName)) {
				const filePath = join(session.workDir, fileName);
				try {
					const info = await stat(filePath);
					if (info.isFile()) {
						if (requestedIndex !== null) await this.recordRequestedSegment(session, requestedIndex);
						return { ok: true, filePath };
					}
				} catch {
					// listed but not visible yet - poll again
				}
			}
			const failed = this.waitFailureFor(session, fileName);
			if (failed !== null) return { ok: false, ...failed };
			if (this.now() > deadline) {
				return { ok: false, ...failure('TIMEOUT', `Timed out waiting for ${fileName}`) };
			}
			await sleep(FILE_POLL_MS);
		}
	}

	/** Shortened remux segments keep the same playing time behind the client. */
	private segmentBacklog(session: SessionRecord): number {
		if (session.method !== 'remux') return SEGMENT_BACKLOG;
		return Math.ceil((SEGMENT_BACKLOG * REMUX_SEGMENT_DURATION_SEC) / session.segmentDurationSec);
	}

	/** Record the segment the client is at, wake the encoder and prune behind it. */
	private async recordRequestedSegment(session: SessionRecord, index: number): Promise<void> {
		session.lastRequestedSegment = Math.max(session.lastRequestedSegment, index);
		void this.evaluateThrottle(session);
		const stale = segmentsToPrune(
			session.lastRequestedSegment,
			session.pruneFloor,
			this.segmentBacklog(session)
		);
		if (stale.length === 0) return;
		await Promise.all(
			stale.flatMap((oldIndex) => [
				rm(join(session.workDir, segmentFileNameFor(oldIndex)), { force: true }).catch(
					() => undefined
				),
				rm(join(session.workDir, lowSegmentFileNameFor(oldIndex)), { force: true }).catch(
					() => undefined
				)
			])
		);
		session.pruneFloor = Math.max(session.pruneFloor, stale[stale.length - 1] + 1);
	}

	/** Wait for the fMP4 init segment (written before the first playlist update). */
	async waitForInitSegment(
		id: string,
		timeoutMs = STREAM_WAIT_TIMEOUT_MS,
		fileName: string = INIT_SEGMENT_NAME
	): Promise<FileResult> {
		if (fileName !== INIT_SEGMENT_NAME && fileName !== LOW_INIT_SEGMENT_NAME) {
			return { ok: false, ...failure('SEGMENT_NOT_FOUND', 'Unknown init segment') };
		}
		const playlist = await this.waitForPlaylist(id, timeoutMs);
		if (!playlist.ok)
			return { ok: false, status: playlist.status, code: playlist.code, error: playlist.error };
		const session = this.sessions.get(id);
		if (!session) {
			return { ok: false, ...failure('SESSION_NOT_FOUND', 'Session not found') };
		}
		if (fileName === LOW_INIT_SEGMENT_NAME && !session.ladder) {
			return {
				ok: false,
				...failure('SEGMENT_NOT_FOUND', 'This session has no 720p init segment')
			};
		}
		const filePath = join(session.workDir, fileName);
		const deadline = this.now() + 5000;
		for (;;) {
			session.lastAccessAt = this.now();
			try {
				const info = await stat(filePath);
				if (info.isFile() && info.size > 0) return { ok: true, filePath };
			} catch {
				// not written yet
			}
			if (this.now() > deadline) {
				return { ok: false, ...failure('SEGMENT_NOT_FOUND', 'Init segment missing') };
			}
			await sleep(FILE_POLL_MS);
		}
	}

	/**
	 * Convert one embedded subtitle stream to WebVTT on demand and return its
	 * text; the result is kept for later sessions of the same file. Text streams
	 * convert; bitmap streams (PGS/VobSub) fail with 422 SUBTITLE_UNAVAILABLE.
	 *
	 * With `atSec`, a position in the session's timeline, only the lines around it
	 * are returned unless the whole track is already there.
	 */
	async getSubtitleVtt(id: string, streamIndex: number, atSec?: number): Promise<SubtitleResult> {
		const session = this.sessions.get(id);
		if (!session) {
			return { ok: false, status: 404, code: 'SESSION_NOT_FOUND', error: 'Session not found' };
		}
		// Only sidecars for subtitle tracks this session was created with; an
		// arbitrary index would otherwise spawn a doomed ffmpeg per request.
		if (!session.subtitleIndexes.has(streamIndex)) {
			return {
				ok: false,
				status: 404,
				code: 'SUBTITLE_NOT_FOUND',
				error: 'Subtitle track not found'
			};
		}
		const request = {
			sessionId: session.id,
			sourcePath: session.sourcePath,
			streamIndex,
			textStreamIndexes: session.textSubtitleIndexes,
			ffmpegPath: this.ffmpegPath()
		};
		let error = session.failedSubtitles.get(streamIndex);
		if (error === undefined && atSec !== undefined) {
			const early = await this.subtitles.getWindow(request, session.startPositionSec + atSec);
			// Not a verdict on the track: the full extraction may still succeed.
			if (!early.ok) {
				return { ok: false, status: 422, code: 'SUBTITLE_UNAVAILABLE', error: early.error };
			}
			return { ok: true, text: shiftWebVtt(early.text, session.startPositionSec) };
		}
		if (error === undefined) {
			const result = await this.subtitles.get(request);
			if (result.ok) {
				// Cue timestamps are file time from 0; the session timeline starts
				// at startPositionSec and is rebased to 0, so shift the cues.
				return { ok: true, text: shiftWebVtt(result.text, session.startPositionSec) };
			}
			error = result.error;
			session.failedSubtitles.set(streamIndex, error);
		}
		return { ok: false, status: 422, code: 'SUBTITLE_UNAVAILABLE', error };
	}
}

let singleton: PlaybackManager | null = null;

export function getPlaybackManager(): PlaybackManager {
	singleton ??= new PlaybackManager();
	return singleton;
}

/** Replace the singleton (tests). */
export function setPlaybackManager(manager: PlaybackManager | undefined): void {
	singleton = manager ?? null;
}

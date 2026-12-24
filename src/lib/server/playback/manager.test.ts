import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { PlaybackManager } from './manager.js';
import { getFfmpegPath, probeFfmpeg } from './ffmpeg.js';
import { clearAccelerationProbeCache } from './hardware-accel.js';
import type { PlaybackDecision } from '#lib/types/playback.js';
import type { PlaybackSettings } from '#lib/validation/schemas.js';

const ffmpeg = await probeFfmpeg();
const describeWithFfmpeg = ffmpeg.available ? describe : describe.skip;

function settings(overrides: Partial<PlaybackSettings> = {}): PlaybackSettings {
	return {
		enabled: true,
		maxConcurrentJobs: 1,
		threadsPerJob: 1,
		idleTimeoutSec: 60,
		maxEncodeAheadSec: 0,
		transcodeAcceleration: 'off',
		transcodeGpuIndex: 0,
		transcodeVaapiDevice: '',
		transcodeHardwareDecode: true,
		transcodeHardwareTonemap: true,
		transcodeQuality: 'balanced',
		adaptiveBitrate: 'off',
		trickplayEnabled: true,
		trickplayIntervalSec: 10,
		trickplayWidth: 320,
		maxBitrateMbps: 0,
		tempDir: '',
		...overrides
	};
}

function remuxDecision(overrides: Partial<PlaybackDecision> = {}): PlaybackDecision {
	return {
		method: 'remux',
		reasons: ['container-unsupported'],
		video: { action: 'copy', sourceCodec: 'h264', hdrToSdr: false, scale: null },
		audio: { trackIndex: 1, action: 'copy', sourceCodec: 'aac', channels: 2 },
		subtitle: { trackIndex: null, delivery: 'none' },
		...overrides
	};
}

function transcodeDecision(overrides: Partial<PlaybackDecision> = {}): PlaybackDecision {
	return {
		method: 'transcode',
		reasons: ['video-codec-unsupported'],
		video: {
			action: 'transcode',
			sourceCodec: 'hevc',
			targetCodec: 'h264',
			hdrToSdr: false,
			scale: null
		},
		audio: {
			trackIndex: 1,
			action: 'transcode',
			sourceCodec: 'ac3',
			targetCodec: 'aac',
			channels: 6,
			targetChannels: 2
		},
		subtitle: { trackIndex: null, delivery: 'none' },
		...overrides
	};
}

function directDecision(): PlaybackDecision {
	return {
		method: 'direct',
		reasons: [],
		video: { action: 'copy', sourceCodec: 'h264', hdrToSdr: false, scale: null },
		audio: { trackIndex: 1, action: 'copy', sourceCodec: 'aac', channels: 2 },
		subtitle: { trackIndex: null, delivery: 'none' }
	};
}

async function waitForStatus(
	manager: PlaybackManager,
	id: string,
	statuses: string[],
	timeoutMs = 15_000
): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const info = manager.get(id);
		if (info === null) return;
		if (statuses.includes(info.status)) return;
		if (Date.now() > deadline) {
			throw new Error(`Timed out waiting for status ${statuses.join(',')} (now ${info.status})`);
		}
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
}

describeWithFfmpeg('PlaybackManager', () => {
	let workRoot = '';
	let source = '';
	let longSource = '';

	beforeAll(() => {
		workRoot = mkdtempSync(join(tmpdir(), 'pb-manager-test-'));
		const srtPath = join(workRoot, 'subs.srt');
		writeFileSync(
			srtPath,
			'1\n00:00:00,000 --> 00:00:02,000\nHello world\n\n2\n00:00:02,000 --> 00:00:05,000\nSecond line\n'
		);
		source = join(workRoot, 'source.mkv');
		execFileSync(
			getFfmpegPath(),
			[
				'-nostdin',
				'-hide_banner',
				'-loglevel',
				'error',
				'-y',
				'-f',
				'lavfi',
				'-i',
				'testsrc=size=320x180:rate=15:duration=5',
				'-f',
				'lavfi',
				'-i',
				'sine=frequency=440:sample_rate=48000:duration=5',
				'-i',
				srtPath,
				'-map',
				'0:v',
				'-map',
				'1:a',
				'-map',
				'2:s',
				'-c:v',
				'libx264',
				'-preset',
				'ultrafast',
				// One keyframe per second (15 fps), so a remux can seek to 2 s
				// and the keyframe-derived VOD playlist is exact.
				'-g',
				'15',
				'-keyint_min',
				'15',
				'-pix_fmt',
				'yuv420p',
				'-c:a',
				'aac',
				'-ac',
				'2',
				'-c:s',
				'srt',
				source
			],
			{ stdio: 'ignore' }
		);
		longSource = join(workRoot, 'long.mkv');
		execFileSync(
			getFfmpegPath(),
			[
				'-nostdin',
				'-hide_banner',
				'-loglevel',
				'error',
				'-y',
				'-f',
				'lavfi',
				'-i',
				'testsrc=size=320x180:rate=15:duration=900',
				'-f',
				'lavfi',
				'-i',
				'sine=frequency=440:sample_rate=48000:duration=900',
				'-c:v',
				'libx264',
				'-preset',
				'ultrafast',
				'-pix_fmt',
				'yuv420p',
				'-c:a',
				'aac',
				'-ac',
				'2',
				longSource
			],
			{ stdio: 'ignore' }
		);
	}, 120_000);

	afterAll(() => {
		rmSync(workRoot, { recursive: true, force: true });
	});

	it('remuxes into fMP4 HLS, serves init/playlist/segments and cleans up on stop', async () => {
		const tempDir = join(workRoot, 's-remux');
		const manager = new PlaybackManager({
			settingsProvider: async () => settings({ tempDir }),
			sweepIntervalMs: 0
		});
		const created = await manager.createSession({
			userId: 'u1',
			kind: 'movie',
			fileId: 'f1',
			sourcePath: source,
			decision: remuxDecision(),
			videoStreamIndex: 0,
			subtitleStreamIndexes: [],
			startPositionSec: 0,
			durationSec: 5
		});
		expect(created.ok).toBe(true);
		if (!created.ok) return;

		const playlist = await manager.waitForPlaylist(created.session.id);
		expect(playlist.ok).toBe(true);

		const vod = manager.getVodPlaylist(created.session.id);
		expect(vod.ok).toBe(true);
		if (vod.ok) {
			expect(vod.text).toContain('#EXT-X-PLAYLIST-TYPE:VOD');
			expect(vod.text).toContain('#EXT-X-MAP:URI="init.mp4"');
			expect(vod.text).toContain('seg_00000.m4s');
			expect(vod.text.trimEnd().endsWith('#EXT-X-ENDLIST')).toBe(true);
		}

		const init = await manager.waitForInitSegment(created.session.id);
		expect(init.ok).toBe(true);

		const segment = await manager.waitForSegment(created.session.id, 'seg_00000.m4s');
		expect(segment.ok).toBe(true);
		if (segment.ok) {
			expect(existsSync(segment.filePath)).toBe(true);
			expect(segment.filePath.startsWith(tempDir)).toBe(true);
		}

		await waitForStatus(manager, created.session.id, ['ended']);
		const ended = manager.get(created.session.id);
		expect(ended?.status).toBe('ended');
		expect(ended?.error).toBeNull();

		if (vod.ok) {
			const produced = readdirSync(join(tempDir, created.session.id)).filter((name) =>
				/^seg_\d{5}\.m4s$/.test(name)
			);
			const planned = (vod.text.match(/#EXTINF/g) ?? []).length;
			expect(planned).toBe(produced.length);
		}

		expect(await manager.stop(created.session.id, 'u1')).toBe('stopped');
		expect(manager.get(created.session.id)).toBeNull();
		expect(existsSync(join(tempDir, created.session.id))).toBe(false);
		expect(await manager.stop(created.session.id, 'u1')).toBe('missing');
		await manager.clear();
	});

	it('transcodes with subtitle burn-in and reports missing segments once the job ended', async () => {
		const tempDir = join(workRoot, 's-transcode');
		const manager = new PlaybackManager({
			settingsProvider: async () => settings({ tempDir }),
			sweepIntervalMs: 0
		});
		const created = await manager.createSession({
			userId: 'u1',
			kind: 'movie',
			fileId: 'f2',
			sourcePath: source,
			decision: transcodeDecision({
				reasons: ['video-codec-unsupported', 'subtitle-burn-in-required'],
				subtitle: { trackIndex: 2, delivery: 'burn-in', codec: 'subrip' }
			}),
			videoStreamIndex: 0,
			fps: 15,
			subtitleStreamIndexes: [],
			startPositionSec: 0,
			durationSec: 5
		});
		expect(created.ok).toBe(true);
		if (!created.ok) return;

		const first = await manager.waitForSegment(created.session.id, 'seg_00000.m4s');
		expect(first.ok).toBe(true);

		await waitForStatus(manager, created.session.id, ['ended', 'failed']);
		const info = manager.get(created.session.id);
		expect(info?.status).toBe('ended');

		const missing = await manager.waitForSegment(created.session.id, 'seg_00099.m4s');
		expect(missing.ok).toBe(false);
		if (!missing.ok) {
			expect(missing.status).toBe(404);
			expect(missing.code).toBe('SEGMENT_NOT_FOUND');
		}
		await manager.stop(created.session.id, 'u1');
		await manager.clear();
	});

	// The stand-in for ffmpeg is a shell script.
	it.skipIf(process.platform === 'win32')(
		'goes on without the graphics card when it refuses the film',
		async () => {
			const tempDir = join(workRoot, 's-card');
			mkdirSync(tempDir, { recursive: true });
			const picky = join(tempDir, 'ffmpeg');
			writeFileSync(
				picky,
				`#!/bin/sh
case "$*" in
	*h264_nvenc*'-f null'*) exit 0;;
	*h264_nvenc*) echo 'not this film' >&2; exit 1;;
esac
exec '${getFfmpegPath()}' "$@"
`,
				{ mode: 0o755 }
			);
			clearAccelerationProbeCache();
			const manager = new PlaybackManager({
				ffmpegPath: () => picky,
				settingsProvider: async () => settings({ tempDir, transcodeAcceleration: 'auto' }),
				sweepIntervalMs: 0
			});
			const created = await manager.createSession({
				userId: 'u1',
				kind: 'movie',
				fileId: 'f-card',
				sourcePath: source,
				decision: transcodeDecision(),
				videoStreamIndex: 0,
				fps: 15,
				subtitleStreamIndexes: [],
				startPositionSec: 0,
				durationSec: 5
			});
			expect(created.ok).toBe(true);
			if (!created.ok) return;
			const first = await manager.waitForSegment(created.session.id, 'seg_00000.m4s');
			expect(first.ok).toBe(true);
			await waitForStatus(manager, created.session.id, ['ended', 'failed']);
			expect(manager.get(created.session.id)).toMatchObject({ status: 'ended', error: null });
			await manager.clear();
		}
	);

	it('converts an embedded subtitle to a WebVTT sidecar once and caches it (direct sessions too)', async () => {
		const tempDir = join(workRoot, 's-sidecar');
		const manager = new PlaybackManager({
			subtitleRoot: () => join(tempDir, 'subtitles'),
			settingsProvider: async () => settings({ tempDir }),
			sweepIntervalMs: 0
		});
		const created = await manager.createSession({
			userId: 'u1',
			kind: 'movie',
			fileId: 'f3',
			sourcePath: source,
			decision: directDecision(),
			videoStreamIndex: 0,
			subtitleStreamIndexes: [2],
			startPositionSec: 0,
			durationSec: 5
		});
		expect(created.ok).toBe(true);
		if (!created.ok) return;

		const first = await manager.getSubtitleVtt(created.session.id, 2);
		expect(first.ok).toBe(true);
		if (first.ok) {
			expect(first.text.startsWith('WEBVTT')).toBe(true);
			expect(first.text).toContain('Hello world');
		}
		const second = await manager.getSubtitleVtt(created.session.id, 2);
		expect(second.ok).toBe(true);

		const missingStream = await manager.getSubtitleVtt(created.session.id, 9);
		expect(missingStream.ok).toBe(false);
		if (!missingStream.ok) {
			expect(missingStream.status).toBe(404);
			expect(missingStream.code).toBe('SUBTITLE_NOT_FOUND');
		}

		await manager.stop(created.session.id, 'u1');
		expect(existsSync(join(tempDir, created.session.id))).toBe(false);
		await manager.clear();
	});

	it('rebases a sidecar to the session start so cues line up after a seek', async () => {
		const tempDir = join(workRoot, 's-sidecar-seek');
		const manager = new PlaybackManager({
			subtitleRoot: () => join(tempDir, 'subtitles'),
			settingsProvider: async () => settings({ tempDir }),
			sweepIntervalMs: 0
		});
		const created = await manager.createSession({
			userId: 'u1',
			kind: 'movie',
			fileId: 'f3b',
			sourcePath: source,
			decision: remuxDecision({
				subtitle: { trackIndex: 2, delivery: 'sidecar', codec: 'subrip' }
			}),
			videoStreamIndex: 0,
			subtitleStreamIndexes: [2],
			startPositionSec: 2,
			durationSec: 5
		});
		expect(created.ok).toBe(true);
		if (!created.ok) return;

		const sidecar = await manager.getSubtitleVtt(created.session.id, 2);
		expect(sidecar.ok).toBe(true);
		if (sidecar.ok) {
			// The 0–2 s cue is behind the session start; the 2–5 s cue now starts at 0.
			expect(sidecar.text).not.toContain('Hello world');
			expect(sidecar.text).toContain('Second line');
			// File-time 00:02.021–00:05.021 rebased by the 2 s session start
			// (the ~21 ms suffix is the container's start_time, shared by the media).
			expect(sidecar.text).toMatch(/00:00:00\.0\d\d --> 00:00:03\.0\d\d/);
		}

		await manager.stop(created.session.id, 'u1');
		await manager.clear();
	});

	it('kills a running encode on stop', async () => {
		const tempDir = join(workRoot, 's-kill');
		const manager = new PlaybackManager({
			settingsProvider: async () => settings({ tempDir }),
			sweepIntervalMs: 0
		});
		const created = await manager.createSession({
			userId: 'u1',
			kind: 'movie',
			fileId: 'f4',
			sourcePath: longSource,
			decision: transcodeDecision(),
			videoStreamIndex: 0,
			subtitleStreamIndexes: [],
			startPositionSec: 0,
			durationSec: 900
		});
		expect(created.ok).toBe(true);
		if (!created.ok) return;
		expect(manager.jobCount()).toBe(1);

		const playlist = await manager.waitForPlaylist(created.session.id);
		expect(playlist.ok).toBe(true);
		expect(manager.get(created.session.id)?.status).toBe('running');

		expect(await manager.stop(created.session.id, 'u1')).toBe('stopped');
		expect(manager.jobCount()).toBe(0);
		expect(existsSync(join(tempDir, created.session.id))).toBe(false);
		// A dying encode must not leave session dirs behind in the temp root.
		expect(readdirSync(tempDir).filter((name) => name.startsWith('pb_'))).toEqual([]);
		await manager.clear();
	});

	it('enforces the concurrent job limit but lets a user replace their own job', async () => {
		const tempDir = join(workRoot, 's-limit');
		const manager = new PlaybackManager({
			settingsProvider: async () => settings({ tempDir, maxConcurrentJobs: 1 }),
			sweepIntervalMs: 0
		});
		const first = await manager.createSession({
			userId: 'u1',
			kind: 'movie',
			fileId: 'f5',
			sourcePath: longSource,
			decision: transcodeDecision(),
			videoStreamIndex: 0,
			subtitleStreamIndexes: [],
			startPositionSec: 0,
			durationSec: 900
		});
		expect(first.ok).toBe(true);
		if (!first.ok) return;

		const other = await manager.createSession({
			userId: 'u2',
			kind: 'movie',
			fileId: 'f6',
			sourcePath: longSource,
			decision: transcodeDecision(),
			videoStreamIndex: 0,
			subtitleStreamIndexes: [],
			startPositionSec: 0,
			durationSec: 900
		});
		expect(other.ok).toBe(false);
		if (!other.ok) {
			expect(other.status).toBe(429);
			expect(other.code).toBe('TRANSCODE_BUSY');
		}

		const own = await manager.createSession({
			userId: 'u1',
			kind: 'movie',
			fileId: 'f7',
			sourcePath: longSource,
			decision: transcodeDecision(),
			videoStreamIndex: 0,
			subtitleStreamIndexes: [],
			startPositionSec: 0,
			durationSec: 900
		});
		expect(own.ok).toBe(true);
		if (!own.ok) return;
		expect(manager.get(first.session.id)).toBeNull();
		expect(manager.jobCount()).toBe(1);

		await manager.stop(own.session.id, 'u1');
		await manager.clear();
	});

	it('reserves the transcoder slot synchronously so concurrent starts cannot exceed the limit', async () => {
		const tempDir = join(workRoot, 's-race');
		const manager = new PlaybackManager({
			settingsProvider: async () => settings({ tempDir, maxConcurrentJobs: 1 }),
			sweepIntervalMs: 0
		});
		const start = (userId: string, fileId: string) =>
			manager.createSession({
				userId,
				kind: 'movie',
				fileId,
				sourcePath: longSource,
				decision: transcodeDecision(),
				videoStreamIndex: 0,
				subtitleStreamIndexes: [],
				startPositionSec: 0,
				durationSec: 900
			});
		const results = await Promise.all([start('u1', 'race-1'), start('u2', 'race-2')]);
		expect(results.filter((result) => result.ok)).toHaveLength(1);
		const busy = results.filter((result) => !result.ok && result.code === 'TRANSCODE_BUSY');
		expect(busy).toHaveLength(1);
		expect(manager.jobCount()).toBe(1);
		await manager.clear();
	});

	it('lets a user replace their own start while it is still being prepared', async () => {
		const tempDir = join(workRoot, 's-own-race');
		const manager = new PlaybackManager({
			settingsProvider: async () => settings({ tempDir, maxConcurrentJobs: 1 }),
			sweepIntervalMs: 0
		});
		const start = (fileId: string) =>
			manager.createSession({
				userId: 'u1',
				kind: 'movie',
				fileId,
				sourcePath: longSource,
				decision: transcodeDecision(),
				videoStreamIndex: 0,
				subtitleStreamIndexes: [],
				startPositionSec: 0,
				durationSec: 900
			});
		const [first, skipped, last] = await Promise.all([start('a'), start('b'), start('c')]);
		expect(first.ok).toBe(true);
		// Overtaken while it waited: starting it would only delay the last one.
		expect(skipped.ok).toBe(false);
		expect(last.ok).toBe(true);
		if (!first.ok || !last.ok) return;
		expect(manager.get(first.session.id)).toBeNull();
		expect(manager.get(last.session.id)?.fileId).toBe('c');
		expect(manager.jobCount()).toBe(1);
		await manager.clear();
	});

	it('refuses transcode jobs when playback transcoding is disabled but still allows direct sessions', async () => {
		const tempDir = join(workRoot, 's-disabled');
		const manager = new PlaybackManager({
			settingsProvider: async () => settings({ tempDir, enabled: false }),
			sweepIntervalMs: 0
		});
		const blocked = await manager.createSession({
			userId: 'u1',
			kind: 'movie',
			fileId: 'f8',
			sourcePath: source,
			decision: remuxDecision(),
			videoStreamIndex: 0,
			subtitleStreamIndexes: [],
			startPositionSec: 0,
			durationSec: 5
		});
		expect(blocked.ok).toBe(false);
		if (!blocked.ok) {
			expect(blocked.status).toBe(503);
			expect(blocked.code).toBe('PLAYBACK_DISABLED');
		}

		const direct = await manager.createSession({
			userId: 'u1',
			kind: 'movie',
			fileId: 'f9',
			sourcePath: source,
			decision: directDecision(),
			videoStreamIndex: 0,
			subtitleStreamIndexes: [],
			startPositionSec: 0,
			durationSec: 5
		});
		expect(direct.ok).toBe(true);
		if (direct.ok) await manager.stop(direct.session.id, 'u1');
		await manager.clear();
	});

	it('sweeps idle sessions after idleTimeoutSec', async () => {
		const tempDir = join(workRoot, 's-idle');
		mkdirSync(tempDir, { recursive: true });
		let clock = 1_000_000;
		const manager = new PlaybackManager({
			now: () => clock,
			settingsProvider: async () => settings({ tempDir, idleTimeoutSec: 10 }),
			sweepIntervalMs: 20
		});
		const created = await manager.createSession({
			userId: 'u1',
			kind: 'movie',
			fileId: 'f10',
			sourcePath: source,
			decision: directDecision(),
			videoStreamIndex: 0,
			subtitleStreamIndexes: [],
			startPositionSec: 0,
			durationSec: 5
		});
		expect(created.ok).toBe(true);
		if (!created.ok) return;
		expect(manager.get(created.session.id)).not.toBeNull();

		// Touch once inside the window: still alive.
		clock += 5_000;
		manager.touch(created.session.id);
		await new Promise((resolve) => setTimeout(resolve, 70));
		expect(manager.get(created.session.id)).not.toBeNull();

		clock += 11_000;
		await new Promise((resolve) => setTimeout(resolve, 120));
		expect(manager.get(created.session.id)).toBeNull();
		await manager.clear();
	});

	it('shortens the encode output by the seek offset so the playlist matches the remaining duration', async () => {
		const tempDir = join(workRoot, 's-offset');
		const manager = new PlaybackManager({
			settingsProvider: async () => settings({ tempDir }),
			sweepIntervalMs: 0
		});
		const created = await manager.createSession({
			userId: 'u1',
			kind: 'movie',
			fileId: 'f11',
			sourcePath: source,
			decision: transcodeDecision(),
			videoStreamIndex: 0,
			fps: 15,
			subtitleStreamIndexes: [],
			startPositionSec: 2,
			durationSec: 5
		});
		expect(created.ok).toBe(true);
		if (!created.ok) return;
		expect(created.session.startPositionSec).toBe(2);
		expect(created.session.durationSec).toBe(5);

		await waitForStatus(manager, created.session.id, ['ended', 'failed']);
		expect(manager.get(created.session.id)?.status).toBe('ended');

		const playlist = await manager.waitForPlaylist(created.session.id);
		expect(playlist.ok).toBe(true);
		if (playlist.ok) {
			expect(playlist.text).toContain('#EXT-X-ENDLIST');
			let total = 0;
			for (const line of playlist.text.split('\n')) {
				if (!line.startsWith('#EXTINF:')) continue;
				total += Number.parseFloat(line.slice('#EXTINF:'.length).split(',')[0]);
			}
			// 5 s source seeked to 2 s: the job encodes only the remaining ~3 s.
			expect(total).toBeGreaterThan(2.0);
			expect(total).toBeLessThan(4.2);
		}

		await manager.stop(created.session.id, 'u1');
		await manager.clear();
	});

	it('pauses the encoder when it runs ahead and resumes on the next segment request', async () => {
		const tempDir = join(workRoot, 's-throttle');
		const manager = new PlaybackManager({
			settingsProvider: async () => settings({ tempDir, maxEncodeAheadSec: 3 }),
			sweepIntervalMs: 0,
			throttleIntervalMs: 15
		});
		const created = await manager.createSession({
			userId: 'u1',
			kind: 'movie',
			fileId: 'f12',
			sourcePath: longSource,
			decision: transcodeDecision(),
			videoStreamIndex: 0,
			fps: 15,
			subtitleStreamIndexes: [],
			startPositionSec: 0,
			durationSec: 900
		});
		expect(created.ok).toBe(true);
		if (!created.ok) return;
		const id = created.session.id;

		for (let i = 0; i < 150; i += 1) {
			if (manager.isJobPaused(id)) break;
			await new Promise((resolve) => setTimeout(resolve, 20));
		}
		expect(manager.isJobPaused(id)).toBe(true);

		const listedSegments = async () => {
			const playlist = await manager.waitForPlaylist(id, 5000);
			expect(playlist.ok).toBe(true);
			if (!playlist.ok) return -1;
			return playlist.text.split('\n').filter((line) => /^seg_\d{5}\.m4s$/.test(line.trim()))
				.length;
		};
		const pausedAt = await listedSegments();
		expect(pausedAt).toBeGreaterThanOrEqual(2);
		expect(pausedAt).toBeLessThan(20);

		// The player finishing the last listed segment wakes the encoder.
		const lastListed = `seg_${String(pausedAt - 1).padStart(5, '0')}.m4s`;
		expect((await manager.waitForSegment(id, lastListed, 5000)).ok).toBe(true);
		const next = await manager.waitForSegment(
			id,
			`seg_${String(pausedAt).padStart(5, '0')}.m4s`,
			15_000
		);
		expect(next.ok).toBe(true);

		await manager.stop(id, 'u1');
		await manager.clear();
	});

	it('prunes segments behind the play head and refuses pruned segments', async () => {
		const tempDir = join(workRoot, 's-prune');
		const manager = new PlaybackManager({
			settingsProvider: async () => settings({ tempDir, maxEncodeAheadSec: 0 }),
			sweepIntervalMs: 0,
			throttleIntervalMs: 0
		});
		const created = await manager.createSession({
			userId: 'u1',
			kind: 'movie',
			fileId: 'f13',
			sourcePath: longSource,
			decision: transcodeDecision(),
			videoStreamIndex: 0,
			fps: 15,
			subtitleStreamIndexes: [],
			startPositionSec: 0,
			durationSec: 900
		});
		expect(created.ok).toBe(true);
		if (!created.ok) return;
		const id = created.session.id;

		const got20 = await manager.waitForSegment(id, 'seg_00020.m4s', 20_000);
		expect(got20.ok).toBe(true);
		const workDir = join(tempDir, id);
		// Backlog of 15: segments 0–4 are gone, segment 20 is still present.
		expect(existsSync(join(workDir, 'seg_00000.m4s'))).toBe(false);
		expect(existsSync(join(workDir, 'seg_00020.m4s'))).toBe(true);
		const pruned = await manager.waitForSegment(id, 'seg_00000.m4s', 500);
		expect(pruned.ok).toBe(false);
		if (!pruned.ok) expect(pruned.code).toBe('SEGMENT_NOT_FOUND');

		await manager.stop(id, 'u1');
		await manager.clear();
	});

	it('serves a VOD playlist whose segment count matches the transcode output', async () => {
		const tempDir = join(workRoot, 's-vod-transcode');
		const manager = new PlaybackManager({
			settingsProvider: async () => settings({ tempDir, maxEncodeAheadSec: 0 }),
			sweepIntervalMs: 0,
			throttleIntervalMs: 0
		});
		const created = await manager.createSession({
			userId: 'u1',
			kind: 'movie',
			fileId: 'f14',
			sourcePath: source,
			decision: transcodeDecision(),
			videoStreamIndex: 0,
			fps: 15,
			subtitleStreamIndexes: [],
			startPositionSec: 0,
			durationSec: 5
		});
		expect(created.ok).toBe(true);
		if (!created.ok) return;
		const id = created.session.id;

		const ready = await manager.waitForPlaylist(id);
		expect(ready.ok).toBe(true);
		const vod = manager.getVodPlaylist(id);
		expect(vod.ok).toBe(true);
		if (vod.ok) {
			// 75 frames at 15 fps, gop 45 -> 3 s + 2 s.
			expect(vod.text).toContain('#EXTINF:3.000000,');
			expect(vod.text).toContain('#EXTINF:2.000000,');
			expect((vod.text.match(/#EXTINF/g) ?? []).length).toBe(2);
		}

		await waitForStatus(manager, id, ['ended']);
		const produced = readdirSync(join(tempDir, id)).filter((name) => /^seg_\d{5}\.m4s$/.test(name));
		expect(produced.length).toBe(2);

		await manager.stop(id, 'u1');
		await manager.clear();
	});

	it('serves an adaptive 720p ladder behind a master playlist when enabled', async () => {
		const hdSource = join(workRoot, 'hd.mp4');
		execFileSync(getFfmpegPath(), [
			'-nostdin',
			'-hide_banner',
			'-loglevel',
			'error',
			'-y',
			'-f',
			'lavfi',
			'-i',
			'testsrc2=size=1920x1080:rate=15:duration=2',
			'-f',
			'lavfi',
			'-i',
			'sine=frequency=440:sample_rate=48000:duration=2',
			'-c:v',
			'libx264',
			'-preset',
			'ultrafast',
			'-pix_fmt',
			'yuv420p',
			'-c:a',
			'aac',
			'-shortest',
			hdSource
		]);
		const tempDir = join(workRoot, 's-ladder');
		const manager = new PlaybackManager({
			settingsProvider: async () =>
				settings({ tempDir, adaptiveBitrate: 'on', maxEncodeAheadSec: 0 }),
			sweepIntervalMs: 0,
			throttleIntervalMs: 0
		});
		const created = await manager.createSession({
			userId: 'u1',
			kind: 'movie',
			fileId: 'f15',
			sourcePath: hdSource,
			decision: transcodeDecision(),
			videoStreamIndex: 0,
			fps: 15,
			subtitleStreamIndexes: [],
			startPositionSec: 0,
			durationSec: 2,
			videoWidth: 1920,
			videoHeight: 1080
		});
		expect(created.ok).toBe(true);
		if (!created.ok) return;
		const id = created.session.id;
		expect(created.session.playlistName).toBe('master.m3u8');

		const ready = await manager.waitForPlaylist(id);
		expect(ready.ok).toBe(true);
		const master = manager.getVodPlaylist(id, 'master.m3u8');
		expect(master.ok).toBe(true);
		if (master.ok) {
			expect(master.text).toContain('main.m3u8');
			expect(master.text).toContain('low.m3u8');
			expect(master.text).toContain('RESOLUTION=1920x1080');
			expect(master.text).toContain('RESOLUTION=1280x720');
		}
		const low = manager.getVodPlaylist(id, 'low.m3u8');
		expect(low.ok).toBe(true);
		if (low.ok) {
			expect(low.text).toContain('#EXT-X-MAP:URI="init_low.mp4"');
			expect(low.text).toContain('seg_low_00000.m4s');
			expect(low.text.trimEnd().endsWith('#EXT-X-ENDLIST')).toBe(true);
		}
		const lowInit = await manager.waitForInitSegment(id, undefined, 'init_low.mp4');
		expect(lowInit.ok).toBe(true);
		const lowSeg = await manager.waitForSegment(id, 'seg_low_00000.m4s');
		expect(lowSeg.ok).toBe(true);

		await waitForStatus(manager, id, ['ended']);
		const produced = readdirSync(join(tempDir, id));
		expect(produced).toContain('seg_00000.m4s');
		expect(produced).toContain('seg_low_00000.m4s');
		expect(produced).toContain('init_low.mp4');
		await manager.stop(id, 'u1');
		await manager.clear();
	});

	it('startup sweep removes only its own pb_ session directories from the temp root', async () => {
		const tempDir = join(workRoot, 's-sweep');
		mkdirSync(join(tempDir, 'pb_stale-session'), { recursive: true });
		writeFileSync(join(tempDir, 'keep-me.txt'), 'not a session');
		const manager = new PlaybackManager({
			settingsProvider: async () => settings({ tempDir }),
			sweepIntervalMs: 0
		});
		const created = await manager.createSession({
			userId: 'u1',
			kind: 'movie',
			fileId: 'f12',
			sourcePath: source,
			decision: directDecision(),
			videoStreamIndex: 0,
			subtitleStreamIndexes: [],
			startPositionSec: 0,
			durationSec: 5
		});
		expect(created.ok).toBe(true);
		if (created.ok) await manager.stop(created.session.id, 'u1');

		expect(existsSync(join(tempDir, 'pb_stale-session'))).toBe(false);
		expect(existsSync(join(tempDir, 'keep-me.txt'))).toBe(true);
		await manager.clear();
	});
});

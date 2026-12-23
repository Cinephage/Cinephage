import { afterEach, beforeAll, describe, it, expect, vi } from 'vitest';
import {
	appendFileSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync
} from 'node:fs';
import { join } from 'node:path';
import type { PlaybackSettings } from '#lib/validation/schemas.js';
import type { TrickplayManifest } from './trickplay-layout.js';
import { TrickplayService, type TrickplaySourceFile } from './trickplay.js';

vi.mock('#lib/logging/index.js', () => ({
	logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
	createChildLogger: vi.fn(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }))
}));

const PARENT = join(process.cwd(), '.test-tmp');
let workRoot = '';
let sourcePath = '';

function settings(overrides: Partial<PlaybackSettings> = {}): PlaybackSettings {
	return {
		enabled: true,
		maxConcurrentJobs: 1,
		threadsPerJob: 0,
		idleTimeoutSec: 60,
		maxEncodeAheadSec: 60,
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

function source(overrides: Partial<TrickplaySourceFile> = {}): TrickplaySourceFile {
	return {
		kind: 'movie',
		fileId: 'file-1',
		absolutePath: sourcePath,
		size: 100,
		relativePath: 'Film.mkv',
		mediaInfo: {
			runtime: 1000.1,
			width: 1920,
			height: 1080,
			streams: {
				container: 'mkv',
				durationSec: 1000.1,
				video: { index: 0, codec: 'h264', width: 1920, height: 1080 },
				audio: [],
				subtitle: []
			}
		},
		...overrides
	};
}

/** Emulate either ffmpeg pass of the trickplay pipeline on disk. */
function writeFakeFfmpegOutput(args: string[], tileCount: number): void {
	const output = args[args.length - 1];
	if (output.endsWith('tile_%05d.jpg')) {
		const tilesDir = join(output, '..');
		for (let index = 0; index < tileCount; index += 1) {
			writeFileSync(join(tilesDir, `tile_${String(index).padStart(5, '0')}.jpg`), `tile-${index}`);
		}
		return;
	}
	const outDir = join(output, '..');
	const sheetCount = Number(args[args.indexOf('-frames:v') + 1]);
	for (let index = 0; index < sheetCount; index += 1) {
		writeFileSync(join(outDir, `sprite_${String(index).padStart(3, '0')}.jpg`), `sheet-${index}`);
	}
}

function fakeRunner(tileCount = 101) {
	return vi.fn(async (args: string[]) => {
		writeFakeFfmpegOutput(args, tileCount);
		return { ok: true };
	});
}

async function waitForReady(service: TrickplayService, file: TrickplaySourceFile) {
	const deadline = Date.now() + 2000;
	for (;;) {
		const info = await service.getTrickplay(file);
		if (info.state === 'ready') return info;
		if (Date.now() > deadline) throw new Error(`Timed out waiting for trickplay: ${info.state}`);
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
}

beforeAll(() => {
	mkdirSync(PARENT, { recursive: true });
});

afterEach(() => {
	if (workRoot) rmSync(workRoot, { recursive: true, force: true });
	workRoot = '';
});

function setup(overrides: Partial<PlaybackSettings> = {}, tileCount = 101) {
	workRoot = mkdtempSync(join(PARENT, 'trickplay-'));
	sourcePath = join(workRoot, 'Film.mkv');
	writeFileSync(sourcePath, '1234567890');
	const runner = fakeRunner(tileCount);
	const service = new TrickplayService({
		root: join(workRoot, 'cache'),
		settingsProvider: async () => settings(overrides),
		runFfmpeg: runner,
		ffmpegPath: () => 'ffmpeg',
		probe: async () => null,
		now: () => Date.now()
	});
	return { service, runner, settingsRoot: join(workRoot, 'cache') };
}

describe('TrickplayService', () => {
	it('queues generation on first metadata request, serves ready manifests and sheet bytes', async () => {
		const { service, runner } = setup();
		const file = source();

		const first = await service.getTrickplay(file);
		expect(first.state).toBe('pending');
		expect(first.available).toBe(false);
		expect(first.tileCount).toBe(101);
		expect(first.retryAfterSec).toBe(2);

		const ready = await waitForReady(service, file);
		expect(ready.available).toBe(true);
		expect(ready.tileWidth).toBe(320);
		expect(ready.tileHeight).toBe(180);
		expect(ready.sheets).toHaveLength(2);
		expect(ready.sheets[0]).toMatchObject({
			index: 0,
			firstTile: 0,
			tileCount: 100,
			url: '/api/playback/trickplay/movie/file-1/sprite_000.jpg'
		});
		expect(ready.sheets[1]).toMatchObject({ index: 1, firstTile: 100, tileCount: 1 });
		expect(runner).toHaveBeenCalledTimes(2);
		const extractArgs = runner.mock.calls[0][0];
		expect(extractArgs).toContain('fps=1/10,scale=320:180:flags=bicubic');
		expect(extractArgs).not.toContain('tile=10x10');
		expect(extractArgs[extractArgs.length - 1]).toContain('tile_%05d.jpg');
		const tileArgs = runner.mock.calls[1][0];
		expect(tileArgs).toContain('tile=10x10');
		expect(tileArgs[tileArgs.length - 1]).toContain('sprite_%03d.jpg');

		const sheet = await service.readSheet('movie', 'file-1', 'sprite_000.jpg');
		expect(sheet?.toString()).toBe('sheet-0');
		expect(await service.readSheet('movie', 'file-1', 'sprite_009.jpg')).toBeNull();
		expect(await service.readSheet('movie', 'file-1', '../index.json')).toBeNull();
		expect(await service.readSheet('movie', '../escape', 'sprite_000.jpg')).toBeNull();
	});

	it('skips up-to-date files, regenerates after source changes or force, and invalidates on settings change', async () => {
		const { service, runner } = setup();
		const file = source();
		expect((await service.generate(file)).status).toBe('ready');
		expect(runner).toHaveBeenCalledTimes(2);
		expect((await service.generate(file)).status).toBe('skipped');
		expect(runner).toHaveBeenCalledTimes(2);

		expect((await service.generate(file, { force: true })).status).toBe('ready');
		expect(runner).toHaveBeenCalledTimes(4);

		appendFileSync(sourcePath, 'changed-size');
		const pending = await service.getTrickplay(file);
		expect(pending.state).toBe('pending');
		await waitForReady(service, file);
		expect(runner).toHaveBeenCalledTimes(6);
	});

	it('returns disabled without spawning ffmpeg when previews are turned off', async () => {
		const { service, runner } = setup({ trickplayEnabled: false });
		const info = await service.getTrickplay(source());
		expect(info.state).toBe('disabled');
		expect(info.available).toBe(false);
		expect((await service.generate(source())).status).toBe('disabled');
		expect(runner).not.toHaveBeenCalled();
	});

	it('reports unavailable during the failure cooldown and recovers after it', async () => {
		workRoot = mkdtempSync(join(PARENT, 'trickplay-'));
		sourcePath = join(workRoot, 'Film.mkv');
		writeFileSync(sourcePath, '1234567890');
		let clock = 1_000;
		let failExtraction = true;
		const runner = vi.fn(async (args: string[]) => {
			if (failExtraction) {
				failExtraction = false;
				return { ok: false, error: 'ffmpeg exploded' };
			}
			writeFakeFfmpegOutput(args, 2);
			return { ok: true };
		});
		const service = new TrickplayService({
			root: join(workRoot, 'cache'),
			settingsProvider: async () => settings(),
			runFfmpeg: runner,
			ffmpegPath: () => 'ffmpeg',
			probe: async () => null,
			now: () => clock
		});
		const file = source();

		const failed = await service.generate(file);
		expect(failed).toMatchObject({ status: 'failed', error: 'ffmpeg exploded' });
		expect((await service.getTrickplay(file)).state).toBe('unavailable');

		clock += 61_000;
		expect((await service.getTrickplay(file)).state).toBe('pending');
		await waitForReady(service, file);
		expect(runner).toHaveBeenCalledTimes(3);
	});

	it('uses the sampled tile count when sampling stops a tile short of the container duration', async () => {
		const { service, runner } = setup({}, 700);
		const file = source({
			mediaInfo: {
				runtime: 7005.991,
				width: 1920,
				height: 1080,
				streams: {
					container: 'mkv',
					durationSec: 7005.991,
					video: { index: 0, codec: 'av1', width: 1920, height: 1080 },
					audio: [],
					subtitle: []
				}
			}
		});
		// Container duration implies 701 tiles, but keyframe sampling produced 700.
		expect((await service.generate(file)).status).toBe('ready');
		expect(runner).toHaveBeenCalledTimes(2);
		const manifest = JSON.parse(
			readFileSync(join(workRoot, 'cache', 'movie', 'file-1', 'index.json'), 'utf8')
		) as TrickplayManifest;
		expect(manifest.tileCount).toBe(700);
		expect(manifest.sheets).toHaveLength(7);
		expect(manifest.sheets[6]).toMatchObject({ index: 6, firstTile: 600, tileCount: 100 });
		const info = await service.getTrickplay(file);
		expect(info.state).toBe('ready');
		expect(info.tileCount).toBe(700);
	});

	it('fails cleanly when ffmpeg produces no frames', async () => {
		const { service } = setup({}, 0);
		expect(await service.generate(source())).toMatchObject({
			status: 'failed',
			error: 'ffmpeg produced no preview frames'
		});
		expect((await service.getTrickplay(source())).state).toBe('unavailable');
	});

	it('probes legacy rows for duration/dimensions and refuses unknown durations', async () => {
		workRoot = mkdtempSync(join(PARENT, 'trickplay-'));
		sourcePath = join(workRoot, 'Film.mkv');
		writeFileSync(sourcePath, '1234567890');
		const probe = vi.fn(async () => ({
			streams: [
				{ index: 2, codec_name: 'hevc', codec_type: 'video', width: 1920, height: 800 },
				{ index: 0, codec_type: 'audio', codec_name: 'aac' }
			],
			format: { format_name: 'matroska,webm', duration: '30' }
		}));
		const runner = fakeRunner(3);
		const service = new TrickplayService({
			root: join(workRoot, 'cache'),
			settingsProvider: async () => settings(),
			runFfmpeg: runner,
			ffmpegPath: () => 'ffmpeg',
			probe: probe as never,
			now: () => 0
		});
		const file = source({ mediaInfo: {} });
		const result = await service.generate(file);
		expect(result.status).toBe('ready');
		expect(probe).toHaveBeenCalledTimes(1);
		const args = runner.mock.calls[0][0];
		expect(args).toContain('-map');
		expect(args).toContain('0:2');
		expect(args).toContain('fps=1/10,scale=320:134:flags=bicubic');
		expect(args[args.length - 1]).toContain('tile_%05d.jpg');

		const unknown = new TrickplayService({
			root: join(workRoot, 'cache2'),
			settingsProvider: async () => settings(),
			runFfmpeg: runner,
			ffmpegPath: () => 'ffmpeg',
			probe: async () => null
		});
		expect((await unknown.generate(file)).status).toBe('failed');
		expect((await unknown.getTrickplay(file)).state).toBe('unavailable');
	});

	it('writes a manifest that records the source fingerprint and generated sheets', async () => {
		const { service } = setup();
		const file = source();
		expect((await service.generate(file)).status).toBe('ready');
		const dir = join(workRoot, 'cache', 'movie', 'file-1');
		const resolved = JSON.parse(readFileSync(join(dir, 'index.json'), 'utf8')) as TrickplayManifest;
		expect(resolved).toMatchObject({
			version: 1,
			kind: 'movie',
			fileId: 'file-1',
			intervalSec: 10,
			tileWidth: 320,
			tileHeight: 180,
			columns: 10,
			rows: 10,
			tileCount: 101
		});
		expect(resolved.sheets).toEqual([
			{ index: 0, firstTile: 0, tileCount: 100, file: 'sprite_000.jpg' },
			{ index: 1, firstTile: 100, tileCount: 1, file: 'sprite_001.jpg' }
		]);
		expect(resolved.sourceKey).toMatch(/^10:\d+$/);
	});
});

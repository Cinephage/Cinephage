/**
 * Probing one library file on demand, with the real probe service and a script
 * in place of ffprobe.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { clearTestDb, createTestDb, type TestDatabase } from '../../../test/db-helper.js';
import {
	episodeFiles,
	languageProfiles,
	languageSettings,
	movieFiles,
	movies,
	rootFolders,
	series
} from '#lib/server/db/schema.js';

const testDb: TestDatabase = createTestDb();

vi.mock('#lib/server/db/index.js', () => ({
	get db() {
		return testDb.db;
	},
	get sqlite() {
		return testDb.sqlite;
	},
	initializeDatabase: vi.fn().mockResolvedValue(undefined)
}));

const OUTPUT = JSON.stringify({
	streams: [
		{ index: 0, codec_type: 'video', codec_name: 'h264', width: 1920, height: 1080 },
		{ index: 1, codec_type: 'audio', codec_name: 'ac3', channels: 6, tags: { language: 'eng' } }
	],
	format: { format_name: 'matroska,webm', duration: '60' }
});

// Windows cannot run the shell script that takes the place of ffprobe.
describe.skipIf(process.platform === 'win32')('probeLibraryFile', () => {
	let dir: string;
	let probe: typeof import('./probe-library-file.js').probeLibraryFile;
	const probeLibraryFile = async (...args: Parameters<typeof probe>) =>
		(await probe(...args)).mediaInfo;

	beforeAll(async () => {
		dir = await mkdtemp(join(tmpdir(), 'cinephage-probe-'));
		vi.stubEnv('FFPROBE_PATH', join(dir, 'ffprobe'));
		for (const folder of ['Test Movie (2026)', 'Test Show (2026)']) {
			await mkdir(join(dir, folder));
			await writeFile(join(dir, folder, 'File.mkv'), '12345');
		}
		await testDb.db.insert(languageProfiles).values({
			id: 'german',
			name: 'German',
			audio: { preferOriginal: false, languages: ['de'], mode: 'prefer' },
			subtitles: [],
			cutoffRank: null,
			minimumScore: 70,
			upgradesAllowed: true
		});
	});

	afterAll(async () => {
		vi.unstubAllEnvs();
		await rm(dir, { recursive: true, force: true });
	});

	beforeEach(async () => {
		// Failures are remembered by the module.
		vi.resetModules();
		({ probeLibraryFile: probe } = await import('./probe-library-file.js'));
		await rm(log(), { force: true });
		await rm(join(dir, 'go'), { force: true });
		clearTestDb(testDb);
		await testDb.db
			.insert(languageSettings)
			.values({ id: 'singleton', defaultProfileId: 'german' })
			.onConflictDoUpdate({ target: languageSettings.id, set: { defaultProfileId: 'german' } });
		await testDb.db
			.insert(rootFolders)
			.values({ id: 'root', name: 'Root', path: dir, mediaType: 'movie' });
		await testDb.db.insert(movies).values({
			id: 'movie',
			tmdbId: 1,
			title: 'Test Movie',
			path: 'Test Movie (2026)',
			rootFolderId: 'root'
		});
		await testDb.db
			.insert(movieFiles)
			.values({ id: 'movie-file', movieId: 'movie', relativePath: 'File.mkv', size: 1 });
		await testDb.db.insert(series).values({
			id: 'series',
			tmdbId: 2,
			title: 'Test Show',
			path: 'Test Show (2026)',
			rootFolderId: 'root'
		});
		await testDb.db.insert(episodeFiles).values({
			id: 'episode-file',
			seriesId: 'series',
			seasonNumber: 1,
			episodeIds: [],
			relativePath: 'File.mkv',
			size: 1
		});
		// The first import of the modules takes long on a busy machine.
	}, 60_000);

	afterEach(() => {
		vi.useRealTimers();
	});

	const useFFprobe = (script: string) =>
		writeFile(join(dir, 'ffprobe'), `#!/bin/sh\necho start >> '${log()}'\n${script}\n`, {
			mode: 0o755
		});
	const useWorkingFFprobe = () => useFFprobe(`cat <<'JSON'\n${OUTPUT}\nJSON`);
	const log = () => join(dir, 'calls');
	const calls = async () =>
		(await readFile(log(), 'utf8').catch(() => '')).split('\n').filter(Boolean);

	const useFakeTimers = () => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
	/** Waits for real work (processes, files) while the clock stands still. */
	async function until(condition: () => boolean | Promise<boolean>) {
		while (!(await condition())) await new Promise((resolve) => setImmediate(resolve));
	}

	const cases = [
		{ kind: 'movie' as const, id: 'movie-file', files: movieFiles, items: movies },
		{ kind: 'episode' as const, id: 'episode-file', files: episodeFiles, items: series }
	];

	it.each(cases)('stores the result like a scan: $kind', async (testCase) => {
		const { kind, id, files, items } = testCase;
		await useWorkingFFprobe();

		expect(await probeLibraryFile(kind, id)).toMatchObject({ audioLanguages: ['eng'] });
		const [file] = await testDb.db.select().from(files);
		expect(file).toMatchObject({ size: 5, mediaInfo: { audioLanguages: ['eng'] } });
		expect(file.mediaInfo!.streams!.audio).toHaveLength(1);
		const [item] = await testDb.db.select().from(items);
		expect(item.languageShortfall).toBe(true);
	});

	it.each(cases)(
		'leaves the row alone when the probe fails: $kind',
		async ({ kind, id, files }) => {
			await useFFprobe('exit 1');
			const before = await testDb.db.select().from(files);
			expect(await probeLibraryFile(kind, id)).toBeNull();
			expect(await testDb.db.select().from(files)).toEqual(before);
		}
	);

	it('leaves the row alone when the probe times out', async () => {
		await useFFprobe('exec sleep 300');
		const before = await testDb.db.select().from(movieFiles);
		useFakeTimers();
		const result = probeLibraryFile('movie', 'movie-file');
		await until(async () => (await calls()).length === 1);
		vi.advanceTimersByTime(30_000);

		expect(await result).toBeNull();
		expect(await testDb.db.select().from(movieFiles)).toEqual(before);
	});

	it('does not try a file again for a while after a failure', async () => {
		await useFFprobe('exit 1');
		await probeLibraryFile('movie', 'movie-file');
		await useWorkingFFprobe();
		expect(await probe('movie', 'movie-file')).toEqual({
			mediaInfo: null,
			reason: 'it could not be probed before'
		});
		expect(await calls()).toHaveLength(1);
		expect(await probeLibraryFile('episode', 'episode-file')).not.toBeNull();

		vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 7 * 60 * 60 * 1000 });
		expect(await probeLibraryFile('movie', 'movie-file')).not.toBeNull();
	});

	it('runs one probe at a time', async () => {
		await useFFprobe(
			`until [ -e '${join(dir, 'go')}' ]; do sleep 0.01; done\n` +
				`echo end >> '${log()}'\ncat <<'JSON'\n${OUTPUT}\nJSON`
		);
		useFakeTimers();
		const results = cases.map(({ kind, id }) => probeLibraryFile(kind, id));
		// Per file the time limit, for one that of ffprobe, for the other that of the wait.
		await until(async () => (await calls()).length === 1 && vi.getTimerCount() === 4);
		await writeFile(join(dir, 'go'), '');

		expect(await Promise.all(results)).not.toContain(null);
		expect(await calls()).toEqual(['start', 'end', 'start', 'end']);
	});

	it('gives up waiting for another probe, and leaves the queue', async () => {
		await useFFprobe(`exec sleep 300`);
		useFakeTimers();
		const { runFFprobe } = await import('./ffprobe.js');
		const path = join(dir, 'Test Movie (2026)', 'File.mkv');
		const other = runFFprobe(path, { timeout: 60_000 });
		await until(async () => (await calls()).length === 1);

		const result = probe('movie', 'movie-file');
		await until(() => vi.getTimerCount() === 3);
		vi.advanceTimersByTime(30_000);
		expect(await result).toEqual({ mediaInfo: null, reason: 'other probes took too long' });
		expect(await calls()).toHaveLength(1);

		vi.advanceTimersByTime(30_000);
		expect(await other).toBeNull();
		await useWorkingFFprobe();
		// It was not its turn, which is no reason to leave the file alone for hours.
		expect(await probeLibraryFile('movie', 'movie-file')).not.toBeNull();
	});

	it('stops when it is cancelled, and does not hold that against the file', async () => {
		await useFFprobe(`echo $$ > '${join(dir, 'go')}'\nexec sleep 300`);
		useFakeTimers();
		const running = new AbortController();
		const waiting = new AbortController();
		const first = probeLibraryFile('movie', 'movie-file', running.signal);
		const pid = async () => Number(await readFile(join(dir, 'go'), 'utf8').catch(() => ''));
		await until(async () => (await pid()) > 0);
		const second = probeLibraryFile('episode', 'episode-file', waiting.signal);
		await until(() => vi.getTimerCount() === 4);

		waiting.abort();
		expect(await second).toBeNull();
		running.abort();
		expect(await first).toBeNull();
		const ffprobePid = await pid();
		await until(() => {
			try {
				return !process.kill(ffprobePid, 0);
			} catch {
				return true;
			}
		});

		await useWorkingFFprobe();
		expect(await probeLibraryFile('movie', 'movie-file', running.signal)).toBeNull();
		expect(await calls()).toHaveLength(1);
		expect(await probeLibraryFile('movie', 'movie-file')).not.toBeNull();
		expect(await probeLibraryFile('episode', 'episode-file')).not.toBeNull();
	});

	it('gives up on a file system that does not answer, and on the next file too', async () => {
		await useWorkingFFprobe();
		const before = await testDb.db.select().from(movieFiles);
		let answer!: (mediaInfo: unknown) => void;
		const extractMediaInfo = vi.fn(() => new Promise((resolve) => (answer = resolve)));
		vi.doMock('./media-info.js', () => ({ mediaInfoService: { extractMediaInfo } }));
		vi.resetModules();
		({ probeLibraryFile: probe } = await import('./probe-library-file.js'));
		try {
			useFakeTimers();
			const result = probeLibraryFile('movie', 'movie-file');
			await until(() => extractMediaInfo.mock.calls.length === 1);
			vi.advanceTimersByTime(120_000);
			expect(await result).toBeNull();
			expect(await probeLibraryFile('episode', 'episode-file')).toBeNull();
			expect(extractMediaInfo).toHaveBeenCalledTimes(1);

			// A late answer must not be stored: an import may have replaced the file.
			answer({ audioLanguages: ['eng'] });
			await new Promise((resolve) => setImmediate(resolve));
			expect(await testDb.db.select().from(movieFiles)).toEqual(before);
		} finally {
			vi.doUnmock('./media-info.js');
		}
	});

	it('returns null for a file that is not on the disk', async () => {
		await testDb.db.update(movieFiles).set({ relativePath: 'Gone.mkv' });
		expect(await probeLibraryFile('movie', 'movie-file')).toBeNull();
		expect(await probeLibraryFile('movie', 'unknown-id')).toBeNull();
	});
});

import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import { mkdtemp, readdir, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SubtitleExtractOptions, SubtitleExtractResult } from './subtitle-extract.js';

interface Run {
	options: SubtitleExtractOptions;
	killed: boolean;
	finish: (result?: SubtitleExtractResult) => Promise<void>;
}

const runs: Run[] = [];

vi.mock('./subtitle-extract.js', () => ({
	extractSubtitlesToVtt: (options: SubtitleExtractOptions) =>
		new Promise<SubtitleExtractResult>((resolve) => {
			const run: Run = {
				options,
				killed: false,
				finish: async (result = { ok: true }) => {
					if (result.ok) {
						for (const { streamIndex, outPath } of options.outputs) {
							await writeFile(outPath, `WEBVTT\n\ntrack ${streamIndex}\n`);
						}
					}
					resolve(result);
				}
			};
			const child = Object.assign(new EventEmitter(), {
				kill: () => {
					run.killed = true;
					resolve({ ok: false, error: 'killed' });
					return true;
				}
			});
			options.onSpawn?.(child as unknown as ChildProcess);
			runs.push(run);
		})
}));

type Text = { format: 'srt' | 'ass'; content: string } | null;
const indexed = vi.hoisted(() => ({ open: vi.fn() }));
vi.mock('./mkv-subtitles.js', () => ({ IndexedSubtitleReader: { open: indexed.open } }));

/** A file with an index, whose full read ends when the test says so. */
function indexedFile() {
	let finish: (text: Text) => void = () => {};
	const reader = {
		readAll: vi.fn(
			(signal: AbortSignal) =>
				new Promise<Text>((resolve) => {
					finish = resolve;
					signal.addEventListener('abort', () => resolve(null));
				})
		),
		readWindow: vi.fn(async (): Promise<Text> => ({ format: 'srt', content: 'passage' })),
		close: vi.fn(async () => {})
	};
	indexed.open.mockResolvedValue(reader);
	return { reader, finish: () => finish({ format: 'srt', content: 'subtitle text' }) };
}

const { EmbeddedSubtitleStore } = await import('./embedded-subtitle-store.js');

describe('EmbeddedSubtitleStore', () => {
	let base: string;
	let film: string;
	let store: InstanceType<typeof EmbeddedSubtitleStore>;

	const ask = (sessionId: string, streamIndex: number, sourcePath = film) =>
		store.get({
			sessionId,
			sourcePath,
			streamIndex,
			textStreamIndexes: [5, 6],
			ffmpegPath: 'ffmpeg'
		});
	const askAround = (sessionId: string, streamIndex: number, atSec: number) =>
		store.getWindow(
			{ sessionId, sourcePath: film, streamIndex, textStreamIndexes: [5, 6], ffmpegPath: 'ffmpeg' },
			atSec
		);
	const nextRun = (count: number) => vi.waitFor(() => expect(runs).toHaveLength(count));

	beforeEach(async () => {
		runs.length = 0;
		indexed.open.mockReset().mockResolvedValue(null);
		base = await mkdtemp(join(tmpdir(), 'subtitle-store-'));
		film = join(base, 'film.mkv');
		await writeFile(film, 'video');
		store = new EmbeddedSubtitleStore(() => join(base, 'cache'));
	});

	afterEach(async () => {
		await store.clear();
		await rm(base, { recursive: true, force: true });
	});

	it('writes every text track in one read and serves the next sessions from disk', async () => {
		const first = ask('s1', 5);
		await nextRun(1);
		expect(runs[0].options.outputs.map((output) => output.streamIndex)).toEqual([5, 6]);
		expect(runs[0].options.timeoutMs).toBeGreaterThanOrEqual(600_000);
		await runs[0].finish();

		expect(await first).toEqual({ ok: true, text: 'WEBVTT\n\ntrack 5\n' });
		expect(await ask('s2', 6)).toEqual({ ok: true, text: 'WEBVTT\n\ntrack 6\n' });
		expect(runs).toHaveLength(1);
		expect((await readdir(join(base, 'cache'))).some((name) => name.endsWith('.tmp'))).toBe(false);
	});

	it('reads only the wanted track when the file indexes its subtitles', async () => {
		const file = indexedFile();
		const result = ask('s1', 6);
		await vi.waitFor(() => expect(file.reader.readAll).toHaveBeenCalled());
		file.finish();
		await nextRun(1);
		expect(runs[0].options.sourcePath).toMatch(/source\.srt$/);
		expect(runs[0].options.outputs.map((output) => output.streamIndex)).toEqual([0]);
		await runs[0].finish();
		expect((await result).ok).toBe(true);
		expect((await ask('s2', 6)).ok).toBe(true);
		expect(runs).toHaveLength(1);
		expect(file.reader.close).toHaveBeenCalled();
	});

	it('serves the passage around a position while the track is being read', async () => {
		const file = indexedFile();
		const passage = askAround('s1', 6, 1000);
		await nextRun(1);
		await runs[0].finish();
		expect(await passage).toEqual({ ok: true, text: 'WEBVTT\n\ntrack 0\n' });
		expect(file.reader.readWindow).toHaveBeenCalledWith(970_000, 1_300_000);
		expect(file.reader.readAll).toHaveBeenCalledTimes(1);

		// The whole track joins the read already under way.
		const full = ask('s1', 6);
		await new Promise((resolve) => setTimeout(resolve, 30));
		file.finish();
		await nextRun(2);
		await runs[1].finish();
		expect((await full).ok).toBe(true);
		expect(indexed.open).toHaveBeenCalledTimes(1);
		expect((await askAround('s2', 6, 0)).ok).toBe(true);
		expect(runs).toHaveLength(2);
	});

	it('has no passage to offer without an index, and does not read the file for it', async () => {
		expect((await askAround('s1', 6, 0)).ok).toBe(false);
		expect(runs).toHaveLength(0);
	});

	it('does not fall back to the whole file for a film that was left', async () => {
		indexedFile();
		const left = ask('s1', 5);
		await vi.waitFor(() => expect(indexed.open).toHaveBeenCalledTimes(1));
		store.release('s1');

		const other = join(base, 'other.mkv');
		await writeFile(other, 'other video');
		const file = indexedFile();
		const next = ask('s2', 5, other);
		expect((await left).ok).toBe(false);
		await vi.waitFor(() => expect(file.reader.readAll).toHaveBeenCalled());
		file.finish();
		await nextRun(1);
		await runs[0].finish();
		expect((await next).ok).toBe(true);
		expect(runs).toHaveLength(1);
	});

	it('keeps extracting after the session ends and shares it with the next one', async () => {
		const first = ask('s1', 5);
		await nextRun(1);
		store.release('s1');
		const second = ask('s2', 6);
		await new Promise((resolve) => setTimeout(resolve, 30));
		await runs[0].finish();

		expect((await first).ok).toBe(true);
		expect((await second).ok).toBe(true);
		expect(runs).toHaveLength(1);
	});

	it('drops an abandoned extraction for another file, but not one in use', async () => {
		const other = join(base, 'other.mkv');
		const third = join(base, 'third.mkv');
		await writeFile(other, 'other video');
		await writeFile(third, 'third video');

		const abandoned = ask('s1', 5);
		await nextRun(1);
		store.release('s1');
		const inUse = ask('s2', 5, other);
		await nextRun(2);
		expect(runs[0].killed).toBe(true);
		expect((await abandoned).ok).toBe(false);

		const last = ask('s3', 5, third);
		await nextRun(3);
		expect(runs[1].killed).toBe(false);
		await runs[1].finish();
		await runs[2].finish();
		expect((await inUse).ok).toBe(true);
		expect((await last).ok).toBe(true);
	});

	it('falls back to the wanted track when one of them breaks the read', async () => {
		const result = ask('s1', 6);
		await nextRun(1);
		await runs[0].finish({ ok: false, error: 'bad track' });
		await nextRun(2);
		expect(runs[1].options.outputs.map((output) => output.streamIndex)).toEqual([6]);
		await runs[1].finish();
		expect((await result).ok).toBe(true);
	});

	it('extracts again when the video file was replaced', async () => {
		const first = ask('s1', 5);
		await nextRun(1);
		await runs[0].finish();
		await first;

		await writeFile(film, 'a better release');
		const second = ask('s2', 5);
		await nextRun(2);
		await runs[1].finish();
		expect((await second).ok).toBe(true);
	});

	it('deletes subtitles unused for a month', async () => {
		const first = ask('s1', 5);
		await nextRun(1);
		await runs[0].finish();
		await first;
		const [old] = await readdir(join(base, 'cache'));
		const longAgo = new Date(Date.now() - 31 * 24 * 60 * 60 * 1000);
		await utimes(join(base, 'cache', old), longAgo, longAgo);

		const other = join(base, 'other.mkv');
		await writeFile(other, 'other video');
		const second = ask('s2', 5, other);
		await nextRun(2);
		await runs[1].finish();
		await second;
		expect(await readdir(join(base, 'cache'))).not.toContain(old);
	});
});

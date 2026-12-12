import { afterEach, describe, expect, it, vi } from 'vitest';

const statMock = vi.hoisted(() => vi.fn());
vi.mock('node:fs/promises', () => ({ stat: statMock }));

import {
	MAX_VIDEO_READ_TIMEOUT_MS,
	MIN_VIDEO_READ_BYTES_PER_SECOND,
	videoReadTimeoutMs,
	withVideoRead
} from './video-reads.js';

/** A read that stays open until released, recording how many run at once. */
function trackedReads() {
	let running = 0;
	let peak = 0;
	const order: number[] = [];
	const releases: Array<() => void> = [];
	const start = (id: number) =>
		withVideoRead(async () => {
			running++;
			peak = Math.max(peak, running);
			order.push(id);
			await new Promise<void>((resolve) => releases.push(resolve));
			running--;
			return id;
		});
	return { start, releases, order, peak: () => peak };
}

/** Lets pending promise callbacks run. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('withVideoRead', () => {
	afterEach(() => {
		delete process.env.SUBTITLE_MAX_VIDEO_READS;
	});

	it('runs whole-video reads one at a time, in the order they asked', async () => {
		const reads = trackedReads();
		const results = [reads.start(1), reads.start(2), reads.start(3)];

		await settle();
		expect(reads.order).toEqual([1]);
		reads.releases[0]();
		await settle();
		expect(reads.order).toEqual([1, 2]);
		reads.releases[1]();
		await settle();
		reads.releases[2]();

		expect(await Promise.all(results)).toEqual([1, 2, 3]);
		expect(reads.order).toEqual([1, 2, 3]);
		expect(reads.peak()).toBe(1);
	});

	it('runs as many at once as SUBTITLE_MAX_VIDEO_READS allows', async () => {
		process.env.SUBTITLE_MAX_VIDEO_READS = '2';
		const reads = trackedReads();
		const results = [reads.start(1), reads.start(2), reads.start(3)];

		await settle();
		expect(reads.order).toEqual([1, 2]);
		reads.releases[0]();
		await settle();
		expect(reads.order).toEqual([1, 2, 3]);
		reads.releases[1]();
		reads.releases[2]();

		await Promise.all(results);
		expect(reads.peak()).toBe(2);
	});

	it('ignores a setting that is not a positive whole number', async () => {
		process.env.SUBTITLE_MAX_VIDEO_READS = '0';
		const reads = trackedReads();
		const results = [reads.start(1), reads.start(2)];

		await settle();
		expect(reads.order).toEqual([1]);
		reads.releases[0]();
		await settle();
		reads.releases[1]();

		await Promise.all(results);
		expect(reads.peak()).toBe(1);
	});

	it('frees the turn when a read fails', async () => {
		await expect(
			withVideoRead(async () => {
				throw new Error('ffmpeg timed out');
			})
		).rejects.toThrow('ffmpeg timed out');

		await expect(withVideoRead(async () => 'next')).resolves.toBe('next');
	});
});

describe('videoReadTimeoutMs', () => {
	afterEach(() => statMock.mockReset());

	it('keeps the base limit for a file read well within it', async () => {
		statMock.mockResolvedValue({ size: 2 * 1024 ** 3 });
		await expect(videoReadTimeoutMs('/media/episode.mkv', 300_000)).resolves.toBe(300_000);
	});

	it('gives a remux the time to be read at the slowest accepted rate', async () => {
		const size = 75 * 1024 ** 3;
		statMock.mockResolvedValue({ size });
		const timeout = await videoReadTimeoutMs('/media/remux.mkv', 300_000);

		expect(timeout).toBe(Math.ceil((size / MIN_VIDEO_READ_BYTES_PER_SECOND) * 1000));
		expect(timeout).toBeGreaterThan(45 * 60 * 1000);
	});

	it('never goes past the cap', async () => {
		statMock.mockResolvedValue({ size: 1024 ** 4 });
		await expect(videoReadTimeoutMs('/media/huge.mkv', 300_000)).resolves.toBe(
			MAX_VIDEO_READ_TIMEOUT_MS
		);
	});

	it('keeps the base limit when the file cannot be read', async () => {
		statMock.mockRejectedValue(new Error('ENOENT'));
		await expect(videoReadTimeoutMs('/media/missing.mkv', 600_000)).resolves.toBe(600_000);
	});
});

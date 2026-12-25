import { EventEmitter } from 'node:events';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const spawnMock = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', async (original) => ({
	...(await original<typeof import('node:child_process')>()),
	spawn: spawnMock
}));

const { h264RestartPoint, parseFrameTimes } = await import('./h264-start.js');

const listing = (...times: number[]) =>
	['#tb 0: 1/1000', ...times.map((ms) => `0, ${ms}, ${ms}, 41, 900, 0x0`)].join('\n') + '\n';

/** One answer per ffmpeg run: a listing, or null for a failed run. */
function ffmpegAnswers(...answers: (string | null)[]) {
	spawnMock.mockImplementation(() => {
		const proc = Object.assign(new EventEmitter(), { stdout: new EventEmitter() });
		const answer = answers.shift() ?? null;
		queueMicrotask(() => {
			if (answer !== null) proc.stdout.emit('data', Buffer.from(answer));
			proc.emit('close', answer === null ? 1 : 0);
		});
		return proc;
	});
}

beforeEach(() => spawnMock.mockReset());

describe('h264RestartPoint', () => {
	it('keeps a keyframe that is an IDR frame, with a single read', async () => {
		ffmpegAnswers(listing(60_019));
		expect(await h264RestartPoint('/m.mkv', 60.018)).toBe(60.018);
		expect(spawnMock).toHaveBeenCalledOnce();
	});

	it('goes back to the last IDR frame', async () => {
		ffmpegAnswers(listing(), listing(50_000, 55_500));
		expect(await h264RestartPoint('/m.mkv', 60)).toBe(55.5);
	});

	it('tells when there is none nearby', async () => {
		ffmpegAnswers(listing(), listing());
		expect(await h264RestartPoint('/m.mkv', 60)).toBe('none');
	});

	it('changes nothing at the start of the file or when the read fails', async () => {
		expect(await h264RestartPoint('/m.mkv', 0)).toBe(0);
		expect(spawnMock).not.toHaveBeenCalled();
		ffmpegAnswers(null);
		expect(await h264RestartPoint('/m.mkv', 60)).toBe(60);
	});
});

describe('parseFrameTimes', () => {
	it('reads the presentation times in the time base of the listing', () => {
		expect(parseFrameTimes('#tb 0: 1/90000\n0, 0, 180000, 1, 2, 0x0\n')).toEqual([2]);
		expect(parseFrameTimes('')).toEqual([]);
	});
});

import { writeFileSync } from 'node:fs';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { EmbeddedSubtitleTrack } from '../sync/embedded-tracks.js';

const ffmpeg = vi.hoisted(() => vi.fn());
const openIndex = vi.hoisted(() => vi.fn());

vi.mock('#lib/logging/index.js', () => ({
	createChildLogger: () => ({ info: vi.fn(), warn: vi.fn(), debug: vi.fn() })
}));
vi.mock('node:child_process', () => ({
	execFile: (
		_path: string,
		args: string[],
		_options: unknown,
		done: (error: Error | null, out?: unknown) => void
	) => {
		try {
			ffmpeg(args);
			done(null, { stdout: '', stderr: '' });
		} catch (error) {
			done(error as Error);
		}
	}
}));
vi.mock('#lib/server/playback/mkv-subtitles.js', () => ({
	IndexedSubtitleReader: { open: openIndex }
}));

const { TrackReads } = await import('./track-reads.js');

const track = (index: number, codec = 'subrip'): EmbeddedSubtitleTrack => ({
	index,
	codec,
	kind: codec === 'hdmv_pgs_subtitle' || codec === 'dvd_subtitle' ? 'image' : 'text',
	language: 'fr',
	forced: false,
	hearingImpaired: false,
	commentary: false
});

/** The stream indexes an ffmpeg run writes out, each one filled with its own name. */
const writeTracks = (args: string[]) => {
	args.forEach((arg, i) => {
		if (arg === '-map') writeFileSync(args[i + 6], `track ${args[i + 1].slice(2)}`);
	});
};
const mapped = (call: number) =>
	(ffmpeg.mock.calls[call][0] as string[]).filter((arg) => arg.startsWith('0:'));

const video = '/no/such/film.mkv';

describe('TrackReads', () => {
	beforeEach(() => {
		ffmpeg.mockReset().mockImplementation(writeTracks);
		openIndex.mockReset().mockResolvedValue(null);
	});

	it('does not go through the video when its index gives the track', async () => {
		const close = vi.fn();
		openIndex.mockResolvedValue({
			readAll: async () => ({ format: 'srt', content: 'from the index' }),
			close
		});

		const content = await new TrackReads().read(video, track(3), [track(4)]);

		expect(content.toString()).toBe('from the index');
		expect(ffmpeg).not.toHaveBeenCalled();
		expect(close).toHaveBeenCalled();
	});

	it('reads the video once for every language when there is no index', async () => {
		const reads = new TrackReads();
		const pgs = track(5, 'hdmv_pgs_subtitle');
		const others = [track(3), track(4, 'ass'), pgs, track(6, 'dvd_subtitle')];

		expect((await reads.read(video, track(3), others)).toString()).toBe('track 3');
		expect((await reads.read(video, track(4, 'ass'), others)).toString()).toBe('track 4');
		expect((await reads.read(video, pgs, others)).toString()).toBe('track 5');

		expect(ffmpeg).toHaveBeenCalledTimes(1);
		expect(mapped(0)).toEqual(['0:3', '0:4', '0:5']);
	});

	it('goes through the video when reading by the index fails half-way', async () => {
		const close = vi.fn();
		openIndex.mockResolvedValue({ readAll: async () => null, close });

		expect((await new TrackReads().read(video, track(3))).toString()).toBe('track 3');
		expect(close).toHaveBeenCalled();
	});

	it('reads the wanted track alone when another one breaks the run', async () => {
		ffmpeg.mockImplementation((args: string[]) => {
			if (args.includes('0:4')) throw new Error('unreadable stream');
			writeTracks(args);
		});

		const content = await new TrackReads().read(video, track(3), [track(4)]);

		expect(content.toString()).toBe('track 3');
		expect(mapped(1)).toEqual(['0:3']);
	});

	it('does not start again after running out of time', async () => {
		ffmpeg.mockImplementation(() => {
			throw Object.assign(new Error('Command failed'), { killed: true });
		});

		await expect(new TrackReads().read(video, track(3), [track(4)])).rejects.toThrow();
		expect(ffmpeg).toHaveBeenCalledTimes(1);
	});

	it('keeps the tracks of two videos apart', async () => {
		const reads = new TrackReads();
		await reads.read(video, track(3));
		await reads.read('/no/such/other.mkv', track(3));

		expect(ffmpeg).toHaveBeenCalledTimes(2);
	});
});

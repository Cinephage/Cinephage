import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { FFprobeOutput } from '#lib/server/library/ffprobe.js';
import type { IndexedTiming } from '#lib/server/playback/mkv-subtitles.js';

const wholeRead = vi.hoisted(() => vi.fn());
const openIndex = vi.hoisted(() => vi.fn());
const probe = vi.hoisted(() => vi.fn());

vi.mock('#lib/logging/index.js', () => ({
	createChildLogger: () => ({ info: vi.fn(), warn: vi.fn(), debug: vi.fn() })
}));
vi.mock('node:child_process', () => ({
	execFile: (
		_path: string,
		args: string[],
		_options: unknown,
		done: (error: Error | null, out: unknown) => void
	) => done(null, { stdout: wholeRead(args), stderr: '' })
}));
vi.mock('#lib/server/playback/mkv-subtitles.js', () => ({
	IndexedSubtitleReader: { open: openIndex }
}));
vi.mock('#lib/server/library/ffprobe.js', async (importOriginal) => ({
	...(await importOriginal<typeof import('#lib/server/library/ffprobe.js')>()),
	runFFprobe: probe
}));

const { findEmbeddedReference } = await import('./embedded-tracks.js');

const video = '/no/such/film.mkv';
const find = () => findEmbeddedReference(video, { language: 'fr', subtitleCueCount: 25 });
const holding = (codec: string) =>
	probe.mockResolvedValue({
		streams: [{ index: 2, codec_name: codec, codec_type: 'subtitle', tags: { language: 'fre' } }]
	} as unknown as FFprobeOutput);
const indexed = (timings: IndexedTiming[] | null) => {
	const close = vi.fn();
	openIndex.mockResolvedValue({ readTimings: async () => timings, close });
	return close;
};
const seconds = (count: number) => Array.from({ length: count }, (_, i) => i * 4000);

describe('findEmbeddedReference through the index', () => {
	beforeEach(() => {
		wholeRead.mockReset().mockReturnValue('');
		openIndex.mockReset().mockResolvedValue(null);
	});

	it('does not go through the video for a text track, and sorts its lines', async () => {
		holding('ass');
		const close = indexed(
			seconds(25)
				.map((at) => ({ startMs: at, endMs: at + 1500, bytes: null }))
				.reverse()
		);

		const reference = await find();

		expect(reference?.spans).toEqual(seconds(25).map((at) => ({ start: at, end: at + 1500 })));
		expect(wholeRead).not.toHaveBeenCalled();
		expect(close).toHaveBeenCalled();
	});

	it('ends a picture where the screen is cleared', async () => {
		holding('hdmv_pgs_subtitle');
		indexed(
			seconds(25).flatMap((at) => [
				{ startMs: at, endMs: at, bytes: 3000 },
				{ startMs: at + 1500, endMs: at + 1500, bytes: 30 }
			])
		);

		const reference = await find();

		expect(reference?.spans).toEqual(seconds(25).map((at) => ({ start: at, end: at + 1500 })));
		expect(wholeRead).not.toHaveBeenCalled();
	});

	it.each(['there is no index', 'its index cannot be read'])(
		'goes through the video when %s',
		async (reason) => {
			holding('hdmv_pgs_subtitle');
			const close = reason === 'there is no index' ? null : indexed(null);
			wholeRead.mockReturnValue(
				seconds(25)
					.map((at) => `${at / 1000},1.5,3000`)
					.join('\n')
			);

			const reference = await find();

			expect(reference?.spans).toHaveLength(25);
			expect(wholeRead).toHaveBeenCalledTimes(1);
			if (close) expect(close).toHaveBeenCalled();
		}
	);
});

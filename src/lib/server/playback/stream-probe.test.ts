import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { StreamInventory } from '#lib/types/playback.js';
import type { FFprobeOutput } from '#lib/server/library/ffprobe.js';

const ffprobeMock = vi.hoisted(() => ({ runFFprobe: vi.fn() }));

vi.mock('#lib/server/library/ffprobe.js', async (importOriginal) => {
	const actual = await importOriginal<typeof import('#lib/server/library/ffprobe.js')>();
	return { ...actual, runFFprobe: ffprobeMock.runFFprobe };
});

const { clearStreamInventoryCache, resolveStreamInventory } = await import('./stream-probe.js');

const PROBED_OUTPUT: FFprobeOutput = {
	format: {
		filename: '/movies/Film.mkv',
		format_name: 'matroska,webm',
		format_long_name: 'Matroska / WebM',
		duration: '3600.0',
		bit_rate: '8000000'
	},
	streams: [
		{
			index: 0,
			codec_name: 'hevc',
			codec_type: 'video',
			pix_fmt: 'yuv420p10le',
			width: 1920,
			height: 1080,
			avg_frame_rate: '24/1',
			disposition: { default: 1 }
		},
		{
			index: 1,
			codec_name: 'eac3',
			codec_type: 'audio',
			channels: 6,
			disposition: { default: 1 }
		}
	]
} as unknown as FFprobeOutput;

function approximate(): StreamInventory {
	return {
		container: 'mkv',
		durationSec: 3600,
		video: { index: 0, codec: 'hevc', bitDepth: 10, width: 1920, height: 1080, fps: 24 },
		audio: [{ index: 0, codec: 'eac3', channels: 6, default: true, forced: false }],
		subtitle: [],
		approximate: true
	};
}

beforeEach(() => {
	clearStreamInventoryCache();
	ffprobeMock.runFFprobe.mockReset();
});

describe('resolveStreamInventory', () => {
	it('returns a real inventory unchanged without probing', async () => {
		const real: StreamInventory = { ...approximate(), approximate: false };
		const result = await resolveStreamInventory('/movies/Film.mkv', 'Film.mkv', 10, real);
		expect(result).toBe(real);
		expect(ffprobeMock.runFFprobe).not.toHaveBeenCalled();
	});

	it('probes a legacy row once, caches the result and returns real stream indexes', async () => {
		ffprobeMock.runFFprobe.mockResolvedValue(PROBED_OUTPUT);
		const first = await resolveStreamInventory('/movies/Film.mkv', 'Film.mkv', 10, approximate());
		expect(first.approximate).toBeUndefined();
		expect(first.video?.codec).toBe('hevc');
		expect(first.audio[0].index).toBe(1);
		expect(first.audio[0].channels).toBe(6);

		const second = await resolveStreamInventory('/movies/Film.mkv', 'Film.mkv', 10, approximate());
		expect(second).toBe(first);
		expect(ffprobeMock.runFFprobe).toHaveBeenCalledTimes(1);
	});

	it('falls back to the summary inventory when ffprobe fails or finds no video', async () => {
		ffprobeMock.runFFprobe.mockResolvedValueOnce(null);
		const fallback = approximate();
		expect(await resolveStreamInventory('/movies/Film.mkv', 'Film.mkv', 10, fallback)).toBe(
			fallback
		);

		ffprobeMock.runFFprobe.mockResolvedValueOnce({
			format: { format_name: 'matroska' },
			streams: [{ index: 0, codec_type: 'audio', codec_name: 'aac' }]
		} as unknown as FFprobeOutput);
		expect(await resolveStreamInventory('/movies/Film.mkv', 'Film.mkv', 10, fallback)).toBe(
			fallback
		);
	});
});

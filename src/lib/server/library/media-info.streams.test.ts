import { describe, it, expect, vi, beforeEach } from 'vitest';

const mockLogger = vi.hoisted(() => ({
	info: vi.fn(),
	warn: vi.fn(),
	error: vi.fn(),
	debug: vi.fn(),
	child: vi.fn().mockReturnThis()
}));

vi.mock('#lib/logging/index.js', () => ({
	logger: mockLogger,
	createChildLogger: vi.fn(() => mockLogger)
}));

const runFFprobeMock = vi.hoisted(() => vi.fn());

vi.mock('./ffprobe.js', async (importOriginal) => {
	const actual = await importOriginal<typeof import('./ffprobe.js')>();
	return { ...actual, runFFprobe: runFFprobeMock };
});

const { mediaInfoService } = await import('./media-info.js');

const probeOutput = {
	streams: [
		{
			index: 0,
			codec_type: 'video',
			codec_name: 'hevc',
			profile: 'Main 10',
			pix_fmt: 'yuv420p10le',
			width: 1920,
			height: 800,
			avg_frame_rate: '24000/1001',
			bit_rate: '5000000'
		},
		{
			index: 1,
			codec_type: 'audio',
			codec_name: 'eac3',
			channels: 6,
			channel_layout: '5.1(side)',
			bit_rate: '640000',
			disposition: { default: 1 },
			tags: { language: 'eng' }
		},
		{
			index: 2,
			codec_type: 'audio',
			codec_name: 'aac',
			channels: 2,
			disposition: { default: 0 },
			tags: { language: 'jpn' }
		},
		{
			index: 3,
			codec_type: 'subtitle',
			codec_name: 'subrip',
			disposition: { default: 1 },
			tags: { language: 'eng' }
		}
	],
	chapters: [
		{
			id: 1,
			time_base: '1/1000000000',
			start: 0,
			start_time: '0.000000',
			end: 3600000000000,
			end_time: '3600.000000',
			tags: { title: 'Opening' }
		},
		{
			id: 2,
			time_base: '1/1000000000',
			start: 3600000000000,
			start_time: '3600.000000',
			end: 5400000000000,
			end_time: '5400.000000'
		}
	],
	format: {
		filename: '/movies/Film.mkv',
		nb_streams: 4,
		nb_programs: 0,
		format_name: 'matroska,webm',
		format_long_name: 'Matroska / WebM',
		duration: '5400',
		bit_rate: '6500000',
		probe_score: 100
	}
};

beforeEach(() => {
	runFFprobeMock.mockReset();
});

describe('MediaInfoService stream inventory persistence', () => {
	it('persists the per-track inventory alongside the unchanged summary fields', async () => {
		runFFprobeMock.mockResolvedValue(probeOutput);

		const info = await mediaInfoService.extractMediaInfo('/movies/Film.mkv');

		expect(info).not.toBeNull();
		// Summary fields keep their existing shape and display names.
		expect(info?.containerFormat).toBe('matroska,webm');
		expect(info?.videoCodec).toBe('HEVC');
		expect(info?.videoProfile).toBe('Main 10');
		expect(info?.videoBitDepth).toBe(10);
		expect(info?.width).toBe(1920);
		expect(info?.height).toBe(800);
		expect(info?.fps).toBe(23.98);
		expect(info?.audioCodec).toBe('DD+');
		expect(info?.audioChannels).toBe(6);
		expect(info?.audioLanguages).toEqual(['eng', 'jpn']);
		expect(info?.subtitleLanguages).toEqual(['eng']);
		expect(info?.chapters).toEqual([
			{ index: 0, title: 'Opening', startSec: 0, endSec: 3600 },
			{ index: 1, title: null, startSec: 3600, endSec: 5400 }
		]);

		// New additive per-track inventory.
		expect(info?.streams?.container).toBe('mkv');
		expect(info?.streams?.video?.codec).toBe('hevc');
		expect(info?.streams?.video?.bitDepth).toBe(10);
		expect(info?.streams?.audio).toHaveLength(2);
		expect(info?.streams?.audio[0]).toMatchObject({
			index: 1,
			codec: 'eac3',
			channels: 6,
			language: 'eng',
			default: true
		});
		expect(info?.streams?.audio[1]).toMatchObject({ index: 2, codec: 'aac', language: 'jpn' });
		expect(info?.streams?.subtitle).toEqual([
			{ index: 3, codec: 'subrip', language: 'eng', title: undefined, default: true, forced: false }
		]);
	});

	it('keeps untagged audio tracks in the inventory, not in the summary list', async () => {
		runFFprobeMock.mockResolvedValue({
			...probeOutput,
			streams: [
				...probeOutput.streams,
				// No language tag at all: what ffprobe reports for a Matroska
				// track tagged `und` and for containers without language metadata.
				{
					index: 4,
					codec_type: 'audio',
					codec_name: 'ac3',
					channels: 6,
					disposition: { default: 0 }
				},
				// MP4 reports the undetermined language as an explicit `und` tag.
				{
					index: 5,
					codec_type: 'audio',
					codec_name: 'aac',
					channels: 2,
					disposition: { default: 0 },
					tags: { language: 'und' }
				},
				// An empty tag is handled like a missing one.
				{
					index: 6,
					codec_type: 'audio',
					codec_name: 'aac',
					channels: 2,
					disposition: { default: 0 },
					tags: { language: '' }
				}
			]
		});

		const info = await mediaInfoService.extractMediaInfo('/movies/Film.mkv');

		// The summary drops the tracks without a tag, so it cannot tell "two
		// tagged tracks" from "two tagged tracks and more of unknown language".
		expect(info?.audioLanguages).toEqual(['eng', 'jpn', 'und']);
		// The inventory has one entry per track.
		expect(info?.streams?.audio.map((track) => track.language)).toEqual([
			'eng',
			'jpn',
			undefined,
			'und',
			undefined
		]);
	});

	it('returns null when ffprobe fails', async () => {
		runFFprobeMock.mockResolvedValue(null);

		const info = await mediaInfoService.extractMediaInfo('/movies/Broken.mkv');
		expect(info).toBeNull();
	});
});

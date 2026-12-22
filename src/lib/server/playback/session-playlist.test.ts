import { beforeEach, describe, expect, it, vi } from 'vitest';

const cuesMock = vi.hoisted(() => vi.fn());
const keyframesMock = vi.hoisted(() => ({
	listKeyframes: vi.fn(),
	findKeyframeAtOrBefore: vi.fn()
}));
vi.mock('./mkv-cues.js', () => ({ readMkvCueData: cuesMock }));
vi.mock('./keyframes.js', () => keyframesMock);
vi.mock('./video-stats.js', () => ({
	resolveVideoStats: vi.fn(async () => null)
}));

const { buildSessionVodPlaylist, clearSessionPlaylistCaches, remuxStartKeyframe } =
	await import('./session-playlist.js');

beforeEach(() => {
	clearSessionPlaylistCaches();
	cuesMock.mockReset().mockResolvedValue(null);
	keyframesMock.listKeyframes.mockReset().mockResolvedValue(null);
	keyframesMock.findKeyframeAtOrBefore.mockReset().mockResolvedValue(42);
});

describe('remuxStartKeyframe', () => {
	it('takes the keyframe from the index of the file, read once', async () => {
		cuesMock.mockResolvedValue({ keyframesSec: [0, 10, 20], durationSec: 30 });
		expect(await remuxStartKeyframe('/m.mkv', 19.9)).toBe(10);
		expect(await remuxStartKeyframe('/m.mkv', 20)).toBe(20);
		expect(cuesMock).toHaveBeenCalledOnce();
		expect(keyframesMock.findKeyframeAtOrBefore).not.toHaveBeenCalled();
	});

	it('probes the file when the index is missing or stops early', async () => {
		expect(await remuxStartKeyframe('/no-index.mkv', 50)).toBe(42);
		cuesMock.mockResolvedValue({ keyframesSec: [0, 10], durationSec: 3000 });
		expect(await remuxStartKeyframe('/partial.mkv', 2000)).toBe(42);
	});
});

describe('buildSessionVodPlaylist', () => {
	it('refuses a remux playlist when no keyframe metadata is available', async () => {
		const plan = await buildSessionVodPlaylist({
			sourcePath: '/tmp/cinephage-no-such-remux-source.mkv',
			method: 'remux',
			startPositionSec: 0,
			durationSec: 120,
			segmentDurationSec: 6
		});
		expect(plan).toBeNull();
	});

	it('scans again after a failed scan', async () => {
		const input = {
			sourcePath: '/m.mp4',
			method: 'remux' as const,
			startPositionSec: 0,
			durationSec: 12,
			segmentDurationSec: 6
		};
		expect(await buildSessionVodPlaylist(input)).toBeNull();
		keyframesMock.listKeyframes.mockResolvedValue([0, 6]);
		expect((await buildSessionVodPlaylist(input))?.durationsSec).toEqual([6, 6]);
	});

	it('still builds a frame-aligned transcode playlist without keyframes', async () => {
		const plan = await buildSessionVodPlaylist({
			sourcePath: '/tmp/cinephage-no-such-transcode-source.mkv',
			method: 'transcode',
			startPositionSec: 0,
			durationSec: 12,
			fps: 24,
			segmentDurationSec: 3
		});
		expect(plan).not.toBeNull();
		expect(plan!.exactFps).toBe(24);
		expect(plan!.durationsSec.length).toBeGreaterThan(0);
		expect(plan!.playlist).toContain('#EXT-X-ENDLIST');
	});
});

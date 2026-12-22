import { describe, expect, it, vi } from 'vitest';

vi.mock('./mkv-cues.js', () => ({
	readMkvCueData: vi.fn(async () => null)
}));
vi.mock('./keyframes.js', () => ({
	listKeyframes: vi.fn(async () => null)
}));
vi.mock('./video-stats.js', () => ({
	resolveVideoStats: vi.fn(async () => null)
}));

const { buildSessionVodPlaylist } = await import('./session-playlist.js');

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

import { describe, it, expect } from 'vitest';
import { decidePlayback, hdrCategories } from './decision.js';
import { BUILT_IN_PROFILES, deviceProfileSchema } from './device-profile.js';
import type {
	AudioStreamFacts,
	DeviceProfileInput,
	StreamInventory,
	SubtitleStreamFacts,
	VideoStreamFacts
} from '#lib/types/playback.js';

type VideoSeed = Partial<VideoStreamFacts>;
type AudioSeed = Partial<AudioStreamFacts>;
type SubtitleSeed = Partial<SubtitleStreamFacts>;

function makeInventory(options: {
	container: StreamInventory['container'];
	video: VideoSeed;
	audio?: AudioSeed[];
	subtitle?: SubtitleSeed[];
	bitrate?: number;
	durationSec?: number;
}): StreamInventory {
	const audioSeeds = options.audio ?? [{ codec: 'aac', channels: 2 }];
	const subtitleSeeds = options.subtitle ?? [];
	return {
		container: options.container,
		bitrate: options.bitrate,
		durationSec: options.durationSec ?? 3600,
		video: {
			index: 0,
			bitDepth: 8,
			width: 1920,
			height: 1080,
			fps: 24,
			...options.video
		} as VideoStreamFacts,
		audio: audioSeeds.map((seed, i) => ({
			index: 1 + i,
			channels: 2,
			language: 'eng',
			default: i === 0,
			forced: false,
			...seed
		})) as AudioStreamFacts[],
		subtitle: subtitleSeeds.map((seed, i) => ({
			index: 1 + audioSeeds.length + i,
			default: false,
			forced: false,
			codec: 'subrip',
			...seed
		})) as SubtitleStreamFacts[]
	};
}

function customProfile(overrides: Partial<DeviceProfileInput> = {}): DeviceProfileInput {
	return deviceProfileSchema.parse({
		directPlay: [
			{
				type: 'video',
				container: 'mkv,mp4',
				videoCodec: 'h264,hevc,av1',
				audioCodec: 'aac,ac3,eac3,opus'
			}
		],
		transcode: [
			{
				type: 'video',
				protocol: 'hls',
				container: 'mp4',
				videoCodec: 'h264',
				audioCodec: 'aac',
				segmentLength: 3,
				maxAudioChannels: 2
			}
		],
		video: [
			{ codec: 'h264', maxBitDepth: 8, maxResolution: '1920x1080' },
			{ codec: 'hevc', maxBitDepth: 10, maxResolution: '1920x1080' },
			{ codec: 'av1', maxBitDepth: 10, maxResolution: '1920x1080' }
		],
		audio: [
			{ codec: 'aac', maxChannels: 6 },
			{ codec: 'ac3', maxChannels: 6 },
			{ codec: 'eac3', maxChannels: 6 },
			{ codec: 'opus', maxChannels: 6 }
		],
		subtitles: [{ format: 'vtt', method: 'external' }],
		...overrides
	});
}

describe('decidePlayback - direct play', () => {
	it('direct plays a compatible file with no reasons', () => {
		const decision = decidePlayback(
			makeInventory({ container: 'mp4', video: { codec: 'h264' } }),
			BUILT_IN_PROFILES.web
		);
		expect(decision).toEqual({
			method: 'direct',
			reasons: [],
			video: { action: 'copy', sourceCodec: 'h264', hdrToSdr: false, scale: null },
			audio: { trackIndex: 1, action: 'copy', sourceCodec: 'aac', channels: 2 },
			subtitle: { trackIndex: null, delivery: 'none', codec: undefined }
		});
	});

	it('is a table across the library top combinations and the three built-in targets', () => {
		const cases: Array<{ name: string; inventory: StreamInventory }> = [
			{
				name: 'mp4 hevc aac',
				inventory: makeInventory({ container: 'mp4', video: { codec: 'hevc' } })
			},
			{
				name: 'mkv hevc eac3',
				inventory: makeInventory({
					container: 'mkv',
					video: { codec: 'hevc', bitDepth: 10 },
					audio: [{ codec: 'eac3', channels: 6 }]
				})
			},
			{
				name: 'mp4 h264 aac',
				inventory: makeInventory({ container: 'mp4', video: { codec: 'h264' } })
			},
			{
				name: 'mkv hevc aac',
				inventory: makeInventory({
					container: 'mkv',
					video: { codec: 'hevc', bitDepth: 10 },
					audio: [{ codec: 'aac', channels: 6 }]
				})
			},
			{
				name: 'mkv av1 opus',
				inventory: makeInventory({
					container: 'mkv',
					video: { codec: 'av1', bitDepth: 10 },
					audio: [{ codec: 'opus', channels: 2 }]
				})
			},
			{
				name: 'mkv hevc ac3',
				inventory: makeInventory({
					container: 'mkv',
					video: { codec: 'hevc', bitDepth: 10 },
					audio: [{ codec: 'ac3', channels: 6 }]
				})
			},
			{
				name: 'mkv av1 eac3',
				inventory: makeInventory({
					container: 'mkv',
					video: { codec: 'av1', bitDepth: 10 },
					audio: [{ codec: 'eac3', channels: 6 }]
				})
			},
			{
				name: 'mkv av1 aac',
				inventory: makeInventory({
					container: 'mkv',
					video: { codec: 'av1', bitDepth: 10 },
					audio: [{ codec: 'aac', channels: 6 }]
				})
			},
			{
				name: 'mkv h264 ac3',
				inventory: makeInventory({
					container: 'mkv',
					video: { codec: 'h264' },
					audio: [{ codec: 'ac3', channels: 6 }]
				})
			},
			{
				name: 'mkv h264 aac',
				inventory: makeInventory({ container: 'mkv', video: { codec: 'h264' } })
			}
		];

		const expected: Record<string, { web: string; webos: string; android: string }> = {
			'mp4 hevc aac': { web: 'transcode', webos: 'direct', android: 'direct' },
			'mkv hevc eac3': { web: 'transcode', webos: 'direct', android: 'direct' },
			'mp4 h264 aac': { web: 'direct', webos: 'direct', android: 'direct' },
			'mkv hevc aac': { web: 'transcode', webos: 'direct', android: 'direct' },
			'mkv av1 opus': { web: 'remux', webos: 'direct', android: 'direct' },
			'mkv hevc ac3': { web: 'transcode', webos: 'direct', android: 'direct' },
			'mkv av1 eac3': { web: 'remux', webos: 'direct', android: 'direct' },
			'mkv av1 aac': { web: 'remux', webos: 'direct', android: 'direct' },
			'mkv h264 ac3': { web: 'remux', webos: 'direct', android: 'direct' },
			'mkv h264 aac': { web: 'remux', webos: 'direct', android: 'direct' }
		};

		for (const testCase of cases) {
			for (const profileId of ['web', 'webos', 'android'] as const) {
				const method = decidePlayback(testCase.inventory, BUILT_IN_PROFILES[profileId]).method;
				expect(method, `${testCase.name} on ${profileId}`).toBe(expected[testCase.name][profileId]);
			}
		}
	});

	it('throws when the inventory has no video stream', () => {
		const inventory = makeInventory({ container: 'mp4', video: { codec: 'h264' } });
		inventory.video = null;
		expect(() => decidePlayback(inventory, BUILT_IN_PROFILES.web)).toThrow(/no video/);
	});
});

describe('decidePlayback - remux', () => {
	it('remuxes instead of transcoding when only the container is at fault', () => {
		const decision = decidePlayback(
			makeInventory({
				container: 'mkv',
				video: { codec: 'av1', bitDepth: 10 },
				audio: [{ codec: 'opus' }]
			}),
			BUILT_IN_PROFILES.web
		);
		expect(decision.method).toBe('remux');
		expect(decision.reasons).toEqual(['container-unsupported']);
		expect(decision.video).toEqual({
			action: 'copy',
			sourceCodec: 'av1',
			targetCodec: undefined,
			hdrToSdr: false,
			scale: null,
			maxBitrate: undefined
		});
		expect(decision.audio).toEqual({
			trackIndex: 1,
			action: 'copy',
			sourceCodec: 'opus',
			targetCodec: undefined,
			channels: 2,
			targetChannels: undefined
		});
	});

	it('transcodes audio only inside a remux when the codec is not decodable', () => {
		const decision = decidePlayback(
			makeInventory({
				container: 'mkv',
				video: { codec: 'h264' },
				audio: [{ codec: 'ac3', channels: 6 }]
			}),
			BUILT_IN_PROFILES.web
		);
		expect(decision.method).toBe('remux');
		expect(decision.reasons).toEqual(['container-unsupported', 'audio-codec-unsupported']);
		expect(decision.video.action).toBe('copy');
		expect(decision.audio).toMatchObject({
			trackIndex: 1,
			action: 'transcode',
			sourceCodec: 'ac3',
			targetCodec: 'aac',
			channels: 6,
			targetChannels: 2
		});
	});

	it('flags copied Dolby Vision, except profile 7 and files of unknown profile', () => {
		const profile = customProfile({
			video: [{ codec: 'hevc', maxBitDepth: 10, maxResolution: '3840x2160', hdr: ['dv', 'hdr10'] }]
		});
		const flagged = (hdr: string, dolbyVisionProfile?: number) => {
			const inventory = makeInventory({
				container: 'mkv',
				video: { codec: 'hevc', bitDepth: 10, hdr }
			});
			inventory.video!.dolbyVisionProfile = dolbyVisionProfile;
			const decision = decidePlayback(inventory, profile, { forceTranscode: true });
			expect(decision.method).toBe('remux');
			return decision.video.dolbyVision === true;
		};
		expect(flagged('Dolby Vision')).toBe(true);
		expect(flagged('Dolby Vision HDR10', 8)).toBe(true);
		expect(flagged('Dolby Vision HDR10', 7)).toBe(false);
		expect(flagged('Dolby Vision HDR10')).toBe(false);
		expect(flagged('HDR10')).toBe(false);
	});

	it('remuxes when the source exceeds the static bitrate but fits the streaming cap', () => {
		const profile = customProfile({ maxStaticBitrate: 5_000_000, maxStreamingBitrate: 20_000_000 });
		const decision = decidePlayback(
			makeInventory({
				container: 'mkv',
				video: { codec: 'h264' },
				bitrate: 8_000_000
			}),
			profile
		);
		expect(decision.method).toBe('remux');
		expect(decision.reasons).toEqual(['bitrate-exceeds-cap']);
	});

	it('transcodes audio when the channel count exceeds the device limit', () => {
		const profile = customProfile({
			audio: [
				{ codec: 'aac', maxChannels: 2 },
				{ codec: 'ac3', maxChannels: 2 },
				{ codec: 'eac3', maxChannels: 2 },
				{ codec: 'opus', maxChannels: 2 }
			]
		});
		const decision = decidePlayback(
			makeInventory({
				container: 'mp4',
				video: { codec: 'h264' },
				audio: [{ codec: 'aac', channels: 6 }]
			}),
			profile
		);
		expect(decision.method).toBe('remux');
		expect(decision.reasons).toEqual(['audio-channels-unsupported']);
		expect(decision.audio.action).toBe('transcode');
		expect(decision.audio.targetChannels).toBe(2);
	});
});

describe('decidePlayback - transcode', () => {
	it('transcodes HEVC 10-bit to H.264 for the web profile', () => {
		const decision = decidePlayback(
			makeInventory({
				container: 'mkv',
				video: { codec: 'hevc', bitDepth: 10 },
				audio: [{ codec: 'eac3', channels: 6 }]
			}),
			BUILT_IN_PROFILES.web
		);
		expect(decision.method).toBe('transcode');
		expect(decision.reasons).toEqual([
			'container-unsupported',
			'video-codec-unsupported',
			'audio-codec-unsupported'
		]);
		expect(decision.video).toMatchObject({
			action: 'transcode',
			sourceCodec: 'hevc',
			targetCodec: 'h264',
			hdrToSdr: false,
			scale: null
		});
		expect(decision.audio).toMatchObject({
			action: 'transcode',
			sourceCodec: 'eac3',
			targetCodec: 'aac',
			targetChannels: 2
		});
	});

	it('rejects 10-bit video on a profile that only declares 8-bit for the codec', () => {
		const profile = customProfile({
			video: [
				{ codec: 'h264', maxBitDepth: 8, maxResolution: '1920x1080' },
				{ codec: 'hevc', maxBitDepth: 8, maxResolution: '1920x1080' }
			]
		});
		const decision = decidePlayback(
			makeInventory({
				container: 'mkv',
				video: { codec: 'hevc', bitDepth: 10 },
				audio: [{ codec: 'aac' }]
			}),
			profile
		);
		expect(decision.method).toBe('transcode');
		expect(decision.reasons).toEqual(['video-bit-depth-unsupported']);
		expect(decision.video.action).toBe('transcode');
		expect(decision.video.targetCodec).toBe('h264');
	});

	it('flags HDR10 when the profile has no HDR support and tone maps the transcode', () => {
		const decision = decidePlayback(
			makeInventory({
				container: 'mkv',
				video: { codec: 'hevc', bitDepth: 10, hdr: 'HDR10' },
				audio: [{ codec: 'aac' }]
			}),
			customProfile()
		);
		expect(decision.method).toBe('transcode');
		expect(decision.reasons).toEqual(['video-hdr-unsupported']);
		expect(decision.video.hdrToSdr).toBe(true);

		const hdrProfile = customProfile({
			video: [{ codec: 'hevc', maxBitDepth: 10, maxResolution: '1920x1080', hdr: ['hdr10'] }]
		});
		const direct = decidePlayback(
			makeInventory({
				container: 'mkv',
				video: { codec: 'hevc', bitDepth: 10, hdr: 'HDR10' },
				audio: [{ codec: 'aac' }]
			}),
			hdrProfile
		);
		expect(direct.method).toBe('direct');
		expect(direct.video.hdrToSdr).toBe(false);
	});

	it('tone maps when the codec itself is unsupported but the source is HDR', () => {
		const decision = decidePlayback(
			makeInventory({
				container: 'mkv',
				video: { codec: 'hevc', bitDepth: 10, hdr: 'HDR10' }
			}),
			BUILT_IN_PROFILES.web
		);
		expect(decision.method).toBe('transcode');
		expect(decision.reasons).toEqual(['container-unsupported', 'video-codec-unsupported']);
		expect(decision.video.hdrToSdr).toBe(true);
	});

	it('forces a transcode when the file bitrate exceeds the cap and carries the cap', () => {
		const profile = customProfile({ maxStreamingBitrate: 8_000_000, maxStaticBitrate: 8_000_000 });
		const decision = decidePlayback(
			makeInventory({ container: 'mp4', video: { codec: 'h264' }, bitrate: 12_000_000 }),
			profile
		);
		expect(decision.method).toBe('transcode');
		expect(decision.reasons).toEqual(['bitrate-exceeds-cap']);
		expect(decision.video.maxBitrate).toBe(8_000_000);
		expect(decision.audio.action).toBe('copy');
	});

	it('applies a per-request maxBitrate override', () => {
		const decision = decidePlayback(
			makeInventory({ container: 'mp4', video: { codec: 'h264' }, bitrate: 6_000_000 }),
			BUILT_IN_PROFILES.web,
			{ maxBitrate: 4_000_000 }
		);
		expect(decision.method).toBe('transcode');
		expect(decision.reasons).toEqual(['bitrate-exceeds-cap']);
		expect(decision.video.maxBitrate).toBe(4_000_000);
	});

	it('scales the transcode target down to the profile resolution cap', () => {
		const profile = customProfile({
			video: [{ codec: 'h264', maxBitDepth: 8, maxResolution: '1920x1080' }]
		});
		const decision = decidePlayback(
			makeInventory({
				container: 'mp4',
				video: { codec: 'h264', width: 3840, height: 2160 }
			}),
			profile
		);
		expect(decision.method).toBe('transcode');
		expect(decision.reasons).toEqual(['video-resolution-unsupported']);
		expect(decision.video.scale).toEqual({ width: 1920, height: 1080 });

		const scope = decidePlayback(
			makeInventory({
				container: 'mp4',
				video: { codec: 'h264', width: 3840, height: 1608 }
			}),
			profile
		);
		expect(scope.video.scale).toEqual({ width: 1920, height: 804 });
	});

	it('rejects a framerate above the profile maximum', () => {
		const profile = customProfile({
			video: [{ codec: 'h264', maxBitDepth: 8, maxResolution: '1920x1080', maxFramerate: 30 }]
		});
		const decision = decidePlayback(
			makeInventory({ container: 'mp4', video: { codec: 'h264', fps: 60 } }),
			profile
		);
		expect(decision.method).toBe('transcode');
		expect(decision.reasons).toEqual(['video-framerate-unsupported']);
	});

	it('leaves the transcode target undefined when the profile declares no video transcode profile', () => {
		const decision = decidePlayback(
			makeInventory({ container: 'mkv', video: { codec: 'vp8' } }),
			customProfile({ transcode: [] })
		);
		expect(decision.method).toBe('transcode');
		expect(decision.video.targetCodec).toBeUndefined();
	});
});

describe('decidePlayback - audio track selection', () => {
	it('prefers a decodable track over an undecodable default track', () => {
		const decision = decidePlayback(
			makeInventory({
				container: 'mkv',
				video: { codec: 'h264' },
				audio: [
					{ codec: 'ac3', channels: 6, default: true },
					{ codec: 'aac', channels: 2, default: false }
				]
			}),
			BUILT_IN_PROFILES.web
		);
		expect(decision.method).toBe('remux');
		expect(decision.reasons).toEqual(['container-unsupported', 'audio-track-unsupported']);
		expect(decision.audio).toMatchObject({ trackIndex: 2, action: 'copy', sourceCodec: 'aac' });
	});

	it('honours preferredAudioLanguage before the default flag', () => {
		const decision = decidePlayback(
			makeInventory({
				container: 'mp4',
				video: { codec: 'h264' },
				audio: [
					{ codec: 'aac', language: 'eng', default: true },
					{ codec: 'aac', language: 'jpn', default: false }
				]
			}),
			BUILT_IN_PROFILES.web,
			{ preferredAudioLanguage: 'ja' }
		);
		expect(decision.audio.trackIndex).toBe(2);
	});

	it('remuxes when the selected audio track is not the one a direct video element plays', () => {
		// The browser plays track 1 (default); track 2 needs the file remapped.
		const decision = decidePlayback(
			makeInventory({
				container: 'mp4',
				video: { codec: 'h264' },
				audio: [
					{ codec: 'aac', language: 'eng', default: true },
					{ codec: 'aac', language: 'jpn', default: false }
				]
			}),
			BUILT_IN_PROFILES.web,
			{ preferredAudioLanguage: 'ja' }
		);
		expect(decision.method).toBe('remux');
		expect(decision.reasons).toEqual(['audio-track-unsupported']);
		expect(decision.audio).toMatchObject({ trackIndex: 2, action: 'copy' });
	});

	it('retries through a remux when the client reports direct play failed', () => {
		const decision = decidePlayback(
			makeInventory({ container: 'mp4', video: { codec: 'h264' }, audio: [{ codec: 'aac' }] }),
			BUILT_IN_PROFILES.web,
			{ forceTranscode: true }
		);
		expect(decision.method).toBe('remux');
		expect(decision.reasons).toEqual(['direct-play-error']);
	});

	it('honours an explicit audioTrackIndex even when the codec needs transcoding', () => {
		const decision = decidePlayback(
			makeInventory({
				container: 'mp4',
				video: { codec: 'h264' },
				audio: [
					{ codec: 'aac', default: true },
					{ codec: 'ac3', channels: 6, default: false }
				]
			}),
			BUILT_IN_PROFILES.web,
			{ audioTrackIndex: 2 }
		);
		expect(decision.method).toBe('remux');
		expect(decision.reasons).toEqual(['audio-codec-unsupported', 'audio-track-unsupported']);
		expect(decision.audio).toMatchObject({
			trackIndex: 2,
			action: 'transcode',
			targetCodec: 'aac'
		});
	});
});

describe('decidePlayback - subtitles', () => {
	const withSubtitles = (subtitle: SubtitleSeed[]) =>
		makeInventory({
			container: 'mkv',
			video: { codec: 'h264' },
			audio: [{ codec: 'aac' }],
			subtitle
		});

	it('delivers a default text subtitle as a sidecar without transcoding', () => {
		const decision = decidePlayback(
			withSubtitles([{ codec: 'subrip', default: true, language: 'eng' }]),
			BUILT_IN_PROFILES.webos
		);
		expect(decision.method).toBe('direct');
		expect(decision.subtitle).toEqual({ trackIndex: 2, delivery: 'sidecar', codec: 'subrip' });
	});

	it('burns in a default PGS subtitle the TV cannot render and transcodes', () => {
		const decision = decidePlayback(
			withSubtitles([{ codec: 'hdmv_pgs_subtitle', default: true }]),
			BUILT_IN_PROFILES.webos
		);
		expect(decision.method).toBe('transcode');
		expect(decision.reasons).toEqual(['subtitle-burn-in-required']);
		expect(decision.subtitle).toEqual({
			trackIndex: 2,
			delivery: 'burn-in',
			codec: 'hdmv_pgs_subtitle'
		});
		expect(decision.video.action).toBe('transcode');
	});

	it('does not pick a burned-in subtitle for a client that refuses them', () => {
		const pick = (tracks: SubtitleSeed[], subtitleTrackIndex?: number) =>
			decidePlayback(withSubtitles(tracks), BUILT_IN_PROFILES.webos, {
				subtitleBurnIn: false,
				subtitleTrackIndex
			});
		const pgs: SubtitleSeed = { codec: 'hdmv_pgs_subtitle', language: 'fre', forced: true };
		const full: SubtitleSeed = { codec: 'subrip', language: 'fre' };

		// Full dialogue is no stand-in for the forced lines.
		expect(pick([pgs, full])).toMatchObject({ method: 'direct', subtitle: { trackIndex: null } });
		expect(pick([pgs, full, { ...full, forced: true }])).toMatchObject({
			method: 'direct',
			subtitle: { trackIndex: 4, delivery: 'sidecar' }
		});
		// Asking for the track by name still works.
		expect(pick([pgs, full], 2).subtitle.delivery).toBe('burn-in');
	});

	it('skips subtitles entirely when subtitleTrackIndex is null', () => {
		const decision = decidePlayback(
			withSubtitles([{ codec: 'hdmv_pgs_subtitle', default: true }]),
			BUILT_IN_PROFILES.webos,
			{ subtitleTrackIndex: null }
		);
		expect(decision.method).toBe('direct');
		expect(decision.subtitle).toEqual({ trackIndex: null, delivery: 'none', codec: undefined });
	});

	it('prefers a forced subtitle over a default one', () => {
		const decision = decidePlayback(
			withSubtitles([
				{ codec: 'subrip', default: true },
				{ codec: 'hdmv_pgs_subtitle', forced: true }
			]),
			BUILT_IN_PROFILES.webos
		);
		expect(decision.subtitle).toEqual({
			trackIndex: 3,
			delivery: 'burn-in',
			codec: 'hdmv_pgs_subtitle'
		});
	});

	it('keeps PGS embedded on a direct-played Media3 file instead of sidecar/burn-in', () => {
		const decision = decidePlayback(
			withSubtitles([{ codec: 'hdmv_pgs_subtitle', default: true }]),
			BUILT_IN_PROFILES.android
		);
		expect(decision.method).toBe('direct');
		expect(decision.subtitle).toEqual({
			trackIndex: 2,
			delivery: 'embed',
			codec: 'hdmv_pgs_subtitle'
		});
	});

	it('burns in PGS for an embed-only profile once direct play is impossible', () => {
		// The Media3 profile embeds MKV subtitles, but an unsupported container
		// forces an HLS session whose fMP4 output carries no subtitle stream.
		const decision = decidePlayback(
			makeInventory({
				container: 'avi',
				video: { codec: 'h264' },
				audio: [{ codec: 'aac' }],
				subtitle: [{ codec: 'hdmv_pgs_subtitle', default: true }]
			}),
			BUILT_IN_PROFILES.android
		);
		expect(decision.method).toBe('transcode');
		expect(decision.reasons).toEqual(['container-unsupported', 'subtitle-burn-in-required']);
		expect(decision.subtitle.delivery).toBe('burn-in');
	});

	it('burns in a bitmap track even when a profile lists it as external', () => {
		// Our sidecar endpoint only produces WebVTT from text tracks.
		const decision = decidePlayback(
			withSubtitles([{ codec: 'hdmv_pgs_subtitle', default: true }]),
			customProfile({
				subtitles: [{ format: 'hdmv_pgs_subtitle', method: 'external' }]
			})
		);
		expect(decision.method).toBe('transcode');
		expect(decision.reasons).toEqual(['subtitle-burn-in-required']);
		expect(decision.subtitle.delivery).toBe('burn-in');
	});

	it('keeps ASS sidecar on the web profile and honours an explicit subtitle choice', () => {
		const tracks: SubtitleSeed[] = [
			{ codec: 'hdmv_pgs_subtitle', default: true },
			{ codec: 'ass', default: false }
		];
		const auto = decidePlayback(withSubtitles(tracks), BUILT_IN_PROFILES.web);
		expect(auto.method).toBe('transcode');
		expect(auto.reasons).toEqual(['container-unsupported', 'subtitle-burn-in-required']);

		const chosen = decidePlayback(withSubtitles(tracks), BUILT_IN_PROFILES.web, {
			subtitleTrackIndex: 3
		});
		expect(chosen.method).toBe('remux');
		expect(chosen.reasons).toEqual(['container-unsupported']);
		expect(chosen.subtitle).toEqual({ trackIndex: 3, delivery: 'sidecar', codec: 'ass' });
	});

	it('burns in when a profile declares no subtitle capabilities at all', () => {
		const decision = decidePlayback(
			withSubtitles([{ codec: 'subrip', default: true }]),
			customProfile({ subtitles: [] })
		);
		expect(decision.method).toBe('transcode');
		expect(decision.reasons).toEqual(['subtitle-burn-in-required']);
		expect(decision.subtitle.delivery).toBe('burn-in');
	});
});

describe('hdrCategories', () => {
	it('maps the stored HDR display names to profile tokens', () => {
		expect(hdrCategories(undefined)).toEqual([]);
		expect(hdrCategories('HDR10')).toEqual(['hdr10']);
		expect(hdrCategories('HLG')).toEqual(['hlg']);
		expect(hdrCategories('HDR10+')).toEqual(['hdr10plus']);
		expect(hdrCategories('Dolby Vision HDR10')).toEqual(['dv', 'hdr10']);
		expect(hdrCategories('Dolby Vision')).toEqual(['dv']);
		expect(hdrCategories('PQ10')).toEqual(['hdr10']);
	});
});

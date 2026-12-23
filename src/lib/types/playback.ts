/**
 * Playback decision types shared by the stream inventory persisted at probe
 * time, the device profile the client sends, and the `/api/playback/*` routes.
 *
 * Everything here is plain data so the schema types, pure decision code and
 * route handlers can agree on one vocabulary without importing each other's
 * server modules.
 */

/** Canonical container families a playback decision reasons about. */
export type MediaContainer = 'mkv' | 'mp4' | 'webm' | 'ts' | 'avi' | 'mpeg' | 'other';

export interface VideoStreamFacts {
	/** Absolute ffprobe stream index (`0:<index>` when building ffmpeg args). */
	index: number;
	/** Lower-case ffprobe codec_name (`h264`, `hevc`, `av1`, …). */
	codec: string;
	profile?: string;
	level?: number;
	bitDepth?: number;
	width?: number;
	height?: number;
	fps?: number;
	bitrate?: number;
	pixFmt?: string;
	/** Display name from the media-info HDR detector (`HDR10`, `HLG`, `Dolby Vision HDR10`, …). */
	hdr?: string;
	/** Dolby Vision profile (5, 7, 8…); absent on files scanned before it was kept. */
	dolbyVisionProfile?: number;
	colorTransfer?: string;
	colorPrimaries?: string;
}

export interface AudioStreamFacts {
	index: number;
	codec: string;
	profile?: string;
	channels?: number;
	channelLayout?: string;
	sampleRate?: number;
	bitrate?: number;
	language?: string;
	title?: string;
	default: boolean;
	forced: boolean;
}

export interface SubtitleStreamFacts {
	index: number;
	codec: string;
	language?: string;
	title?: string;
	default: boolean;
	forced: boolean;
	/** Set only when flagged; absent on files probed before it was recorded. */
	hearingImpaired?: boolean;
	commentary?: boolean;
}

/**
 * Per-track stream inventory persisted as `mediaInfo.streams` at probe time.
 * Only local files get one (`.strm` placeholders have nothing to transcode).
 */
export interface StreamInventory {
	container: MediaContainer;
	durationSec?: number;
	/** Container total bit rate when ffprobe reports it. */
	bitrate?: number;
	video: VideoStreamFacts | null;
	audio: AudioStreamFacts[];
	subtitle: SubtitleStreamFacts[];
	/** True when derived from a legacy summary and therefore missing tracks. */
	approximate?: boolean;
}

/**
 * One chapter marker from the file's container, in file time seconds.
 * Persisted as `mediaInfo.chapters` at probe time and returned by
 * `POST /api/playback/start` so the player can draw markers and a chapter list.
 */
export interface MediaChapter {
	/** Zero-based position in the file's chapter list. */
	index: number;
	/** Container title, or null for an unnamed chapter. */
	title: string | null;
	startSec: number;
	endSec: number;
}

export type TrickplayState = 'ready' | 'pending' | 'unavailable' | 'disabled';

/** One sprite sheet of scrub thumbnails served by the trickplay image route. */
export interface TrickplaySheet {
	index: number;
	url: string;
	firstTile: number;
	tileCount: number;
}

/**
 * Scrub-preview metadata for one library file. Tiles are laid out in `columns`
 * by `rows` cells per sheet in row-major order; tile index is
 * `Math.floor(positionSec / intervalSec)` clamped to `tileCount - 1`, then
 * `sheet = Math.floor(tile / (columns * rows))`.
 */
export interface TrickplayInfo {
	available: boolean;
	state: TrickplayState;
	intervalSec: number;
	tileWidth: number;
	tileHeight: number;
	columns: number;
	rows: number;
	tileCount: number;
	durationSec: number | null;
	sheets: TrickplaySheet[];
	/** Suggested poll delay while `state` is `pending`. */
	retryAfterSec?: number;
}

export type PlaybackMethod = 'direct' | 'remux' | 'transcode';

/** Stable machine-readable reasons a file cannot direct play on a device. */
export type PlaybackReason =
	| 'container-unsupported'
	| 'video-codec-unsupported'
	| 'video-bit-depth-unsupported'
	| 'video-hdr-unsupported'
	| 'video-resolution-unsupported'
	| 'video-framerate-unsupported'
	| 'bitrate-exceeds-cap'
	| 'audio-codec-unsupported'
	| 'audio-channels-unsupported'
	| 'audio-track-unsupported'
	| 'subtitle-burn-in-required'
	| 'direct-play-error';

/**
 * How the selected subtitle reaches the client:
 *  - `embed`: the client renders the track from the container (direct play);
 *  - `sidecar`: a WebVTT URL next to the session (text tracks only);
 *  - `burn-in`: rendered into the video by the server.
 */
export type SubtitleDelivery = 'none' | 'sidecar' | 'burn-in' | 'embed';

/** One direct-play capability row; comma lists match Jellyfin's profile shape. */
export interface DirectPlayProfileInput {
	type: 'video' | 'audio';
	container?: string;
	videoCodec?: string;
	audioCodec?: string;
}

export interface TranscodingProfileInput {
	type: 'video' | 'audio';
	protocol?: 'hls' | 'http';
	container?: string;
	videoCodec?: string;
	audioCodec?: string;
	segmentLength?: number;
	maxAudioChannels?: number;
}

export interface VideoCodecProfileInput {
	codec: string;
	/** Maximum bit depth the device decodes for this codec; defaults to 8 when absent. */
	maxBitDepth?: number;
	/** `WIDTHxHEIGHT` cap the device decodes for this codec. */
	maxResolution?: string;
	/** Accepted HDR categories (`hdr10`, `hlg`, `hdr10plus`, `dv`); absent = SDR only. */
	hdr?: string[];
	maxFramerate?: number;
}

export interface AudioCodecProfileInput {
	codec: string;
	maxChannels?: number;
}

export interface SubtitleProfileInput {
	format: string;
	method: 'embed' | 'external' | 'burnIn';
}

/** The client-owned, Jellyfin-shaped device profile (small subset). */
export interface DeviceProfileInput {
	name?: string;
	maxStreamingBitrate?: number;
	maxStaticBitrate?: number;
	directPlay?: DirectPlayProfileInput[];
	transcode?: TranscodingProfileInput[];
	video?: VideoCodecProfileInput[];
	audio?: AudioCodecProfileInput[];
	subtitles?: SubtitleProfileInput[];
}

/** How good a transcoded picture has to be, against its speed and size. */
export type TranscodeQuality = 'low' | 'balanced' | 'high';

/** A graphics card of the server, as the playback settings show it. */
export interface GraphicsCard {
	encoder: 'nvenc' | 'vaapi';
	/** NVENC: its index. VA-API: its render node. */
	id: string;
	/** Model or make. */
	name: string;
	works: boolean;
	/** Its driver converts HDR to SDR. */
	tonemap: boolean;
	/** `access`: Cinephage may not open it. `encode`: the test encode failed. */
	problem: 'access' | 'encode' | null;
	/** What ffmpeg said. */
	error: string | null;
}

export interface GraphicsCardsResponse {
	success: boolean;
	cards: GraphicsCard[];
	/** The one that converts video with the saved settings; null = the processor. */
	active: Pick<GraphicsCard, 'encoder' | 'id'> | null;
}

export interface PlaybackDecision {
	method: PlaybackMethod;
	reasons: PlaybackReason[];
	video: {
		action: 'copy' | 'transcode';
		sourceCodec?: string;
		/** Encoder target when transcoding (v1 software H.264). */
		targetCodec?: string;
		hdrToSdr: boolean;
		/** The copied stream is Dolby Vision and has to be announced as such. */
		dolbyVision?: boolean;
		/** Output resolution when the source exceeds the profile's decode cap. */
		scale: { width: number; height: number } | null;
		maxBitrate?: number;
	};
	audio: {
		trackIndex: number | null;
		action: 'copy' | 'transcode';
		sourceCodec?: string;
		targetCodec?: string;
		channels?: number;
		targetChannels?: number;
	};
	subtitle: {
		trackIndex: number | null;
		delivery: SubtitleDelivery;
		codec?: string;
	};
}

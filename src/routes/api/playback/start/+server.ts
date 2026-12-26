/**
 * POST /api/playback/start - the one playback negotiation call.
 *
 * Body: `{ kind?: "movie"|"episode", fileId, profileId? | profile?, positionSec?,
 * audioTrackIndex?, subtitleTrackIndex? (null = no subtitles), preferredAudioLanguage?,
 * subtitleBurnIn?, maxBitrate? }`. The caller sends a Jellyfin-shaped device profile or names a
 * built-in one; the server answers direct | remux | transcode with the reason
 * list, the selected tracks, container chapters and a playback URL:
 *  - direct: the existing Range route, played straight from disk;
 *  - remux / transcode: an fMP4 HLS playlist of a freshly started session job
 *    (`/api/playback/session/<id>/main.m3u8`), seek by starting a new session
 *    with `positionSec`.
 * Every response carries a `sessionId` (direct sessions hold the sidecar/stop
 * state, HLS sessions also own the ffmpeg job).
 */

import type { RequestHandler } from './$types.js';
import { z } from 'zod';
import { requireAuth } from '#lib/server/auth/authorization.js';
import {
	isStreamShortcut,
	resolveLocalLibraryFile
} from '#lib/server/library/local-file-resolver.js';
import { inventoryFromMediaInfo } from '#lib/server/library/stream-inventory.js';
import { resolveMediaChapters } from '#lib/server/library/chapters.js';
import { ensureSegmentsForFile } from '#lib/server/playback/segments.js';
import {
	listPlayableSidecarSubtitles,
	resolvePlaybackOwner
} from '#lib/server/playback/sidecar-subtitles.js';
import { deviceProfileSchema, getBuiltInProfile } from '#lib/server/playback/device-profile.js';
import { audioStartsLate } from '#lib/server/playback/audio-start.js';
import {
	decidePlayback,
	isTextSubtitleCodec,
	type DecideOptions
} from '#lib/server/playback/decision.js';
import { h264RestartPoint } from '#lib/server/playback/h264-start.js';
import { REMUX_SEEK_CUSHION_SEC } from '#lib/server/playback/keyframes.js';
import { getPlaybackManager } from '#lib/server/playback/manager.js';
import { PLAYLIST_NAME } from '#lib/server/playback/recipe.js';
import { remuxStartKeyframe } from '#lib/server/playback/session-playlist.js';
import { resolveStreamInventory } from '#lib/server/playback/stream-probe.js';
import { getPlaybackSettings } from '#lib/server/settings/playback.js';
import { createChildLogger } from '#lib/logging/index.js';
import { hiddenLibrariesFor, isFileHidden } from '#lib/server/library/visibility.js';

const logger = createChildLogger({ module: 'PlaybackStart', logDomain: 'streams' });

const requestSchema = z.object({
	kind: z.enum(['movie', 'episode']).default('movie'),
	fileId: z.string().min(1),
	profileId: z.string().min(1).optional(),
	profile: deviceProfileSchema.optional(),
	positionSec: z.number().min(0).max(604800).optional(),
	audioTrackIndex: z.number().int().min(0).optional(),
	subtitleTrackIndex: z.number().int().min(0).nullable().optional(),
	preferredAudioLanguage: z.string().min(1).optional(),
	/** False keeps the server from picking image subtitles, which it burns into the picture. */
	subtitleBurnIn: z.boolean().optional(),
	maxBitrate: z.number().int().positive().optional(),
	/** Client-side direct play failed; retry through a remux/transcode session. */
	forceTranscode: z.boolean().optional()
});

/** Negotiate and start playback for a library file, returning the plan, tracks, chapters, segments and subtitle owners */
export const POST: RequestHandler = async (event) => {
	const authError = requireAuth(event);
	if (authError) return authError;
	const user = event.locals.user!;

	let rawBody: unknown;
	try {
		rawBody = await event.request.json();
	} catch {
		return Response.json({ error: 'Invalid JSON body' }, { status: 400 });
	}

	const parsed = requestSchema.safeParse(rawBody);
	if (!parsed.success) {
		return Response.json(
			{
				error: 'Invalid playback request',
				details: parsed.error.issues.map((issue) => ({
					path: issue.path.join('.'),
					message: issue.message
				}))
			},
			{ status: 400 }
		);
	}
	const body = parsed.data;

	if (body.profile && body.profileId) {
		return Response.json({ error: 'Send either profile or profileId, not both' }, { status: 400 });
	}
	const profile = body.profile ?? (body.profileId ? getBuiltInProfile(body.profileId) : undefined);
	if (!profile) {
		return Response.json(
			{
				error: body.profileId
					? `Unknown profileId: ${body.profileId}`
					: 'profile or profileId is required'
			},
			{ status: 400 }
		);
	}

	try {
		const file = isFileHidden(body.kind, body.fileId, hiddenLibrariesFor(user))
			? null
			: await resolveLocalLibraryFile(body.kind, body.fileId);
		if (!file) return Response.json({ error: 'File not found' }, { status: 404 });

		if (isStreamShortcut(file)) {
			return Response.json(
				{
					error: 'Stream placeholders are not transcoded; resolve the .strm source on the player',
					code: 'NOT_LOCAL_FILE'
				},
				{ status: 409 }
			);
		}

		let inventory = inventoryFromMediaInfo(file.mediaInfo);
		if (inventory.approximate) {
			// Legacy rows carry no stream indexes; probe now so ffmpeg is never
			// handed the summary's synthetic 0:0 audio/video indexes.
			inventory = await resolveStreamInventory(
				file.absolutePath,
				file.relativePath,
				file.size,
				inventory
			);
		}
		if (!inventory.video) {
			return Response.json(
				{ error: 'No probed video stream for this file', code: 'NO_MEDIA_INFO' },
				{ status: 409 }
			);
		}

		if (
			body.audioTrackIndex !== undefined &&
			!inventory.audio.some((track) => track.index === body.audioTrackIndex)
		) {
			return Response.json({ error: 'Unknown audioTrackIndex' }, { status: 400 });
		}
		if (
			body.subtitleTrackIndex !== undefined &&
			body.subtitleTrackIndex !== null &&
			!inventory.subtitle.some((track) => track.index === body.subtitleTrackIndex)
		) {
			return Response.json({ error: 'Unknown subtitleTrackIndex' }, { status: 400 });
		}

		const settings = await getPlaybackSettings();
		let effectiveMaxBitrate = body.maxBitrate;
		if (settings.maxBitrateMbps > 0) {
			const globalCap = Math.round(settings.maxBitrateMbps * 1_000_000);
			effectiveMaxBitrate =
				effectiveMaxBitrate === undefined ? globalCap : Math.min(effectiveMaxBitrate, globalCap);
		}

		const decideOptions: DecideOptions = {
			audioTrackIndex: body.audioTrackIndex,
			subtitleTrackIndex: body.subtitleTrackIndex,
			preferredAudioLanguage: body.preferredAudioLanguage,
			subtitleBurnIn: body.subtitleBurnIn,
			maxBitrate: effectiveMaxBitrate,
			forceTranscode: body.forceTranscode
		};
		let decision = decidePlayback(inventory, profile, decideOptions);

		if (inventory.approximate && decision.method !== 'direct') {
			return Response.json(
				{
					error: 'Could not probe this file for remux/transcode playback',
					code: 'NO_MEDIA_INFO'
				},
				{ status: 409 }
			);
		}

		const durationSec = inventory.durationSec ?? null;
		const requestedPosition = body.positionSec ?? 0;
		const maxPosition = durationSec !== null ? Math.max(0, durationSec - 1) : requestedPosition;
		const clampedPosition = Math.min(requestedPosition, maxPosition);
		let startPositionSec = 0;
		let seekPositionSec: number | undefined;
		if (decision.method !== 'direct') {
			startPositionSec = clampedPosition;
			if (decision.method === 'remux' && clampedPosition > 0) {
				// A copy cannot start mid-GOP; report the keyframe the session
				// really starts at so the client maps its timeline honestly, and
				// seek slightly past it to avoid ffmpeg's exact-boundary fallback.
				const keyframe = await remuxStartKeyframe(file.absolutePath, clampedPosition);
				const start =
					keyframe !== null && inventory.video?.codec === 'h264'
						? await h264RestartPoint(file.absolutePath, keyframe)
						: keyframe;
				if (start === 'none') {
					decideOptions.convertVideo = true;
					decision = decidePlayback(inventory, profile, decideOptions);
				} else if (start !== null) {
					startPositionSec = start;
					if (start > 0) seekPositionSec = start + REMUX_SEEK_CUSHION_SEC;
				}
			}
		}

		if (
			decision.method !== 'direct' &&
			decision.audio.action === 'copy' &&
			decision.audio.trackIndex !== null &&
			(await audioStartsLate(
				file.absolutePath,
				file.size,
				decision.audio.trackIndex,
				startPositionSec
			))
		) {
			decision = decidePlayback(inventory, profile, { ...decideOptions, convertAudio: true });
		}

		// Container chapters ride along with the negotiation so the player can
		// draw markers immediately; legacy rows are probed once and cached.
		const chapters = await resolveMediaChapters(file.absolutePath, file.size, file.mediaInfo);
		// Typed skip ranges (intro/recap/credits) derived from those chapter
		// names on first negotiation and stored, Jellyfin media-segments style.
		const segments = await ensureSegmentsForFile(body.kind, body.fileId, chapters, durationSec);
		// The player searches/downloads subtitles by media owner (movie or
		// episode id) and attaches the stored sidecars via their playback URL.
		const media = await resolvePlaybackOwner(body.kind, body.fileId);
		const sidecarSubtitles = await listPlayableSidecarSubtitles(body.kind, body.fileId);
		const created = await getPlaybackManager().createSession({
			userId: user.id,
			kind: body.kind,
			fileId: body.fileId,
			sourcePath: file.absolutePath,
			decision,
			videoStreamIndex: inventory.video.index,
			fps: inventory.video.fps,
			startPositionSec,
			seekPositionSec,
			durationSec,
			bitrate:
				inventory.bitrate ?? (durationSec ? Math.round((file.size * 8) / durationSec) : undefined),
			subtitleStreamIndexes: inventory.subtitle.map((track) => track.index),
			textSubtitleStreamIndexes: inventory.subtitle
				.filter((track) => isTextSubtitleCodec(track.codec))
				.map((track) => track.index),
			videoWidth: inventory.video.width,
			videoHeight: inventory.video.height,
			videoHdr: inventory.video.hdr
		});
		if (!created.ok) {
			const headers: Record<string, string> = {};
			if (created.code === 'TRANSCODE_BUSY') headers['Retry-After'] = '5';
			return Response.json(
				{ error: created.error, code: created.code },
				{ status: created.status, headers }
			);
		}

		const isHls = decision.method !== 'direct';
		const sessionBase = `/api/playback/session/${created.session.id}`;
		const sidecarUrl =
			decision.subtitle.delivery === 'sidecar' && decision.subtitle.trackIndex !== null
				? `${sessionBase}/sub_${decision.subtitle.trackIndex}.vtt`
				: null;

		return Response.json({
			sessionId: created.session.id,
			method: decision.method,
			reasons: decision.reasons,
			playable: true,
			url: isHls
				? `${sessionBase}/${created.session.playlistName ?? PLAYLIST_NAME}`
				: `/api/streaming/library/${body.kind}/${encodeURIComponent(body.fileId)}`,
			protocol: isHls ? 'hls' : 'http',
			container: inventory.container,
			durationSec,
			startPositionSec: isHls ? created.session.startPositionSec : 0,
			approximate: inventory.approximate === true,
			chapters,
			segments,
			media,
			sidecarSubtitles,
			plan: {
				video: decision.video,
				audio: decision.audio,
				subtitle: { ...decision.subtitle, sidecarUrl }
			},
			tracks: {
				audio: inventory.audio.map((track) => ({
					index: track.index,
					codec: track.codec,
					channels: track.channels ?? null,
					channelLayout: track.channelLayout ?? null,
					language: track.language ?? null,
					title: track.title ?? null,
					default: track.default,
					forced: track.forced
				})),
				subtitle: inventory.subtitle.map((track) => ({
					index: track.index,
					codec: track.codec,
					language: track.language ?? null,
					title: track.title ?? null,
					default: track.default,
					forced: track.forced
				}))
			}
		});
	} catch (error) {
		logger.error('[API] Failed to decide playback', error instanceof Error ? error : undefined);
		return Response.json({ error: 'Failed to decide playback' }, { status: 500 });
	}
};

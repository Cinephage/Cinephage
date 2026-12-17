/**
 * POST /api/playback/start - the one playback negotiation call.
 *
 * Body: `{ kind?: "movie"|"episode", fileId, profileId? | profile?, audioTrackIndex?,
 * subtitleTrackIndex? (null = no subtitles), preferredAudioLanguage?, maxBitrate? }`.
 * The caller sends a Jellyfin-shaped device profile or names a built-in one; the
 * server answers direct | remux | transcode with the reason list, the selected
 * tracks and the direct-play URL. T0 only serves direct play: remux/transcode
 * decisions come back with `playable: false` and `url: null` until the HLS
 * packager lands.
 */

import type { RequestHandler } from './$types.js';
import { z } from 'zod';
import { eq } from 'drizzle-orm';
import { requireAuth } from '#lib/server/auth/authorization.js';
import { db } from '#lib/server/db/index.js';
import { episodeFiles, movieFiles } from '#lib/server/db/schema.js';
import { inventoryFromMediaInfo } from '#lib/server/library/stream-inventory.js';
import { deviceProfileSchema, getBuiltInProfile } from '#lib/server/playback/device-profile.js';
import { decidePlayback } from '#lib/server/playback/decision.js';
import { createChildLogger } from '#lib/logging/index.js';

const logger = createChildLogger({ module: 'PlaybackStart', logDomain: 'streams' });

const requestSchema = z.object({
	kind: z.enum(['movie', 'episode']).default('movie'),
	fileId: z.string().min(1),
	profileId: z.string().min(1).optional(),
	profile: deviceProfileSchema.optional(),
	audioTrackIndex: z.number().int().min(0).optional(),
	subtitleTrackIndex: z.number().int().min(0).nullable().optional(),
	preferredAudioLanguage: z.string().min(1).optional(),
	maxBitrate: z.number().int().positive().optional()
});

export const POST: RequestHandler = async (event) => {
	const authError = requireAuth(event);
	if (authError) return authError;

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
		const row =
			body.kind === 'movie'
				? await db
						.select({ relativePath: movieFiles.relativePath, mediaInfo: movieFiles.mediaInfo })
						.from(movieFiles)
						.where(eq(movieFiles.id, body.fileId))
						.get()
				: await db
						.select({ relativePath: episodeFiles.relativePath, mediaInfo: episodeFiles.mediaInfo })
						.from(episodeFiles)
						.where(eq(episodeFiles.id, body.fileId))
						.get();

		if (!row) return Response.json({ error: 'File not found' }, { status: 404 });

		const isStrm =
			row.relativePath.toLowerCase().endsWith('.strm') || row.mediaInfo?.containerFormat === 'strm';
		if (isStrm) {
			return Response.json(
				{
					error: 'Stream placeholders are not transcoded; resolve the .strm source on the player',
					code: 'NOT_LOCAL_FILE'
				},
				{ status: 409 }
			);
		}

		const inventory = inventoryFromMediaInfo(row.mediaInfo);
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

		const decision = decidePlayback(inventory, profile, {
			audioTrackIndex: body.audioTrackIndex,
			subtitleTrackIndex: body.subtitleTrackIndex,
			preferredAudioLanguage: body.preferredAudioLanguage,
			maxBitrate: body.maxBitrate
		});

		// T0: only direct play has a delivery URL. Remux/transcode decisions are
		// returned so the player and tests can see why they are needed.
		const playable = decision.method === 'direct';

		return Response.json({
			method: decision.method,
			reasons: decision.reasons,
			playable,
			url: playable
				? `/api/streaming/library/${body.kind}/${encodeURIComponent(body.fileId)}`
				: null,
			protocol: decision.method === 'direct' ? 'http' : 'hls',
			container: inventory.container,
			durationSec: inventory.durationSec ?? null,
			approximate: inventory.approximate === true,
			plan: {
				video: decision.video,
				audio: decision.audio,
				subtitle: decision.subtitle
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

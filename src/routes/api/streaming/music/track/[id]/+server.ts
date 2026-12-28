import type { RequestHandler } from './$types.js';
import { resolveTrackStream } from '#lib/server/music/playback/resolver.js';
import { getTrackPlaybackFacts } from '#lib/server/music/loudness.js';

/**
 * GET /api/streaming/music/track/{id}
 *
 * What the player needs before it presses play: where the audio comes from and
 * the stable URL it should load. The upstream URL is never exposed - playback
 * always goes through the proxy below, which keeps Range semantics and hides
 * expiring provider links.
 *
 * Also returns the audio facts the Signal Path sheet and loudness leveling
 * need (codec, bitrate, sample rate, bit depth, channels, duration, and the
 * ReplayGain 2.0 gains against -18 LUFS). Provider-backed tracks have no local
 * file, so those fields stay null.
 */
export const GET: RequestHandler = async (event) => {
	if (!event.locals.apiKey && !event.locals.user) {
		return Response.json({ error: 'Unauthorized' }, { status: 401 });
	}

	const outcome = await resolveTrackStream(event.params.id);
	if (outcome.status === 'ok') {
		const facts = getTrackPlaybackFacts(event.params.id);
		return Response.json({
			success: true,
			trackId: event.params.id,
			source: outcome.stream.source,
			contentType: outcome.stream.contentType,
			streamUrl: `/api/streaming/music/track/${event.params.id}/stream`,
			expiresAt: outcome.stream.expiresAt,
			codec: facts?.codec ?? null,
			bitrateKbps: facts?.bitrateKbps ?? null,
			sampleRateHz: facts?.sampleRateHz ?? null,
			bitDepth: facts?.bitDepth ?? null,
			channels: facts?.channels ?? null,
			durationSec: facts?.durationSec ?? null,
			loudness: facts?.loudness ?? null
		});
	}

	if (outcome.status === 'provider-unavailable') {
		return Response.json(
			{ error: 'Track is not playable right now', details: outcome.detail },
			{ status: 503 }
		);
	}

	return Response.json(
		{
			error:
				outcome.status === 'not-stream-backed'
					? 'No local file and this album is not stream-backed'
					: 'Track not found'
		},
		{ status: 404 }
	);
};

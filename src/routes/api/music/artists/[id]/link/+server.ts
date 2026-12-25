import type { RequestHandler } from './$types.js';
import { requireAdmin } from '#lib/server/auth/authorization.js';
import { isAppError } from '#lib/errors/index.js';
import { createChildLogger } from '#lib/logging/index.js';
import { linkArtist, linkCandidates, unlinkArtist } from '#lib/server/music/artist-link.js';

const logger = createChildLogger({ module: 'MusicArtistLinkApi', logDomain: 'system' });
const MBID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function failure(error: unknown, artistId: string) {
	if (isAppError(error)) {
		return Response.json(
			{ error: error.message, errorCode: error.code },
			{ status: error.statusCode }
		);
	}
	logger.error(
		{ artistId, err: error instanceof Error ? error.message : String(error) },
		'[MusicArtist] MusicBrainz link failed'
	);
	return Response.json({ error: 'Could not reach MusicBrainz' }, { status: 502 });
}

/** GET ?q= - MusicBrainz artists to choose from, with their overlap with the library. */
export const GET: RequestHandler = async (event) => {
	const authError = requireAdmin(event);
	if (authError) return authError;
	const query = event.url.searchParams.get('q')?.trim();
	if (!query) return Response.json({ results: [] });
	try {
		return Response.json({ results: await linkCandidates(event.params.id, query) });
	} catch (error) {
		return failure(error, event.params.id);
	}
};

/** POST - link the artist to a MusicBrainz id. */
export const POST: RequestHandler = async (event) => {
	const authError = requireAdmin(event);
	if (authError) return authError;
	const body = (await event.request.json().catch(() => null)) as { mbid?: unknown } | null;
	if (!body || typeof body.mbid !== 'string' || !MBID_RE.test(body.mbid)) {
		return Response.json({ error: 'A MusicBrainz artist id is required' }, { status: 400 });
	}
	try {
		await linkArtist(event.params.id, body.mbid);
		return Response.json({ success: true });
	} catch (error) {
		return failure(error, event.params.id);
	}
};

/** DELETE - remove the link, and keep automatic linking away from this artist. */
export const DELETE: RequestHandler = async (event) => {
	const authError = requireAdmin(event);
	if (authError) return authError;
	try {
		unlinkArtist(event.params.id);
		return Response.json({ success: true });
	} catch (error) {
		return failure(error, event.params.id);
	}
};

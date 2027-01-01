/**
 * GET/POST/DELETE /api/likes - one account's own hearts.
 *
 * GET    ?kind=music-track          -> { ids: string[] }
 * POST   { kind, id }               -> { liked: true }
 * DELETE { kind, id }               -> { liked: false }
 *
 * Every row is keyed by the authenticated user, so a viewer only ever reads
 * or changes their own likes. A like must name a real item of its kind.
 */
import type { RequestHandler } from './$types.js';
import { z } from 'zod';
import { eq } from 'drizzle-orm';
import { requireAuth } from '#lib/server/auth/authorization.js';
import { db } from '#lib/server/db/index.js';
import { tracks } from '#lib/server/db/schema.js';
import {
	LIKE_KINDS,
	isLikeKind,
	likeMedia,
	likedMediaIds,
	unlikeMedia
} from '#lib/server/likes.js';

const likeSchema = z.object({
	kind: z.enum(LIKE_KINDS),
	id: z.string().trim().min(1).max(200)
});

function itemExists(kind: (typeof LIKE_KINDS)[number], id: string): boolean {
	if (kind !== 'music-track') return true;
	const row = db.select({ id: tracks.id }).from(tracks).where(eq(tracks.id, id)).limit(1).get();
	return Boolean(row);
}

export const GET: RequestHandler = async (event) => {
	const authError = requireAuth(event);
	if (authError) return authError;

	const kind = event.url.searchParams.get('kind');
	if (!isLikeKind(kind)) {
		return Response.json({ error: 'kind is required' }, { status: 400 });
	}
	return Response.json({ ids: [...likedMediaIds(event.locals.user!.id, kind)] });
};

async function readLikeRequest(
	request: Request
): Promise<{ kind: (typeof LIKE_KINDS)[number]; id: string } | { error: Response }> {
	let rawBody: unknown;
	try {
		rawBody = await request.json();
	} catch {
		return { error: Response.json({ error: 'Invalid JSON body' }, { status: 400 }) };
	}
	const parsed = likeSchema.safeParse(rawBody);
	if (!parsed.success) {
		return { error: Response.json({ error: 'Invalid like' }, { status: 400 }) };
	}
	if (!itemExists(parsed.data.kind, parsed.data.id)) {
		return { error: Response.json({ error: 'Unknown item' }, { status: 404 }) };
	}
	return parsed.data;
}

export const POST: RequestHandler = async (event) => {
	const authError = requireAuth(event);
	if (authError) return authError;

	const request = await readLikeRequest(event.request);
	if ('error' in request) return request.error;

	likeMedia(event.locals.user!.id, request.kind, request.id);
	return Response.json({ liked: true });
};

export const DELETE: RequestHandler = async (event) => {
	const authError = requireAuth(event);
	if (authError) return authError;

	const request = await readLikeRequest(event.request);
	if ('error' in request) return request.error;

	unlikeMedia(event.locals.user!.id, request.kind, request.id);
	return Response.json({ liked: false });
};

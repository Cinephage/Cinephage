import type { RequestHandler } from './$types';
import { requireAdmin } from '#lib/server/auth/authorization.js';
import {
	ensureArrApiKey,
	ensureDefaultApiKeysForUser,
	getManagedApiKeysForRequest
} from '#lib/server/auth/index.js';
import { createChildLogger } from '#lib/logging/index.js';
import { parseOptionalBody } from '#lib/server/api/validate.js';
import { z } from 'zod';

const logger = createChildLogger({ module: 'ApiKeysApi', logDomain: 'auth' });

const createSchema = z.object({ type: z.literal('arr').optional() });

/**
 * POST /api/settings/system/api-keys
 *
 * Creates the Main and Media Streaming API keys if they are missing. With
 * `{ "type": "arr" }`, creates the key that only works on `/api/radarr` and
 * `/api/sonarr` instead, or returns the one that exists.
 */
export const POST: RequestHandler = async (event) => {
	// Require admin authentication
	const authError = requireAdmin(event);
	if (authError) return authError;

	const { request, locals } = event;

	// After requireAdmin check, user is guaranteed to exist
	const user = locals.user!;
	const { type } = await parseOptionalBody(request, createSchema);

	try {
		const results =
			type === 'arr'
				? { arrKey: await ensureArrApiKey(user.id, request.headers) }
				: await ensureDefaultApiKeysForUser(user.id, request.headers);

		return Response.json(
			{
				success: true,
				data: results
			},
			{ headers: { 'Cache-Control': 'no-store' } }
		);
	} catch (error) {
		logger.error({ err: error, component: 'SystemApiKeysApi' }, 'Error creating API keys');
		return Response.json({ error: 'Failed to create API keys' }, { status: 500 });
	}
};

// GET /api/settings/system/api-keys - List user's API keys
/** The API keys of the signed-in administrator. */
export const GET: RequestHandler = async (event) => {
	// Require admin authentication
	const authError = requireAdmin(event);
	if (authError) return authError;

	const { request } = event;

	try {
		const apiKeysResult = await getManagedApiKeysForRequest(request.headers);

		return Response.json(
			{
				success: true,
				data: [
					apiKeysResult.mainApiKey,
					apiKeysResult.streamingApiKey,
					apiKeysResult.arrApiKey
				].filter(Boolean)
			},
			{ headers: { 'Cache-Control': 'no-store' } }
		);
	} catch (error) {
		logger.error({ err: error, component: 'SystemApiKeysApi' }, 'Error listing API keys');
		return Response.json({ error: 'Failed to list API keys' }, { status: 500 });
	}
};

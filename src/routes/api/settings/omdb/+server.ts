import type { RequestHandler } from './$types';
import { requireAdmin } from '#lib/server/auth/authorization.js';
import { db } from '#lib/server/db/index.js';
import { settings } from '#lib/server/db/schema.js';
import { eq } from 'drizzle-orm';
import { encryptSettingValue } from '#lib/server/settings/secretSettings.js';
import { parseBody } from '#lib/server/api/validate.js';
import { OMDB_API_KEY_SETTING } from '#lib/server/providers/omdb.js';
import { z } from 'zod';

const omdbSettingsSchema = z.object({
	apiKey: z.string().min(1, 'An API key is required')
});

/**
 * OMDb key.
 *
 * OMDb is how Cinephage reads IMDb's season/episode numbering, for series
 * set to the 'imdb' ordering. IMDb has no free API; an OMDb key is personal
 * (free tier of 1,000 requests a day, larger tiers through its Patreon).
 */
export const GET: RequestHandler = async (event) => {
	const authError = requireAdmin(event);
	if (authError) return authError;

	const row = await db.query.settings.findFirst({ where: eq(settings.key, OMDB_API_KEY_SETTING) });

	return Response.json({ success: true, hasApiKey: Boolean(row?.value) });
};

/**
 * Store (or replace) the OMDb API key, encrypted at rest.
 */
export const PUT: RequestHandler = async (event) => {
	const authError = requireAdmin(event);
	if (authError) return authError;

	const { apiKey } = await parseBody(event.request, omdbSettingsSchema);
	const trimmed = apiKey.trim();

	if (!trimmed) {
		return Response.json({ success: true, unchanged: true });
	}

	// OMDb keys are short alphanumeric strings (8 hex characters today).
	if (!/^[A-Za-z0-9]{6,64}$/.test(trimmed)) {
		return Response.json({ error: 'That does not look like an OMDb API key' }, { status: 400 });
	}

	const stored = encryptSettingValue(OMDB_API_KEY_SETTING, trimmed);

	await db
		.insert(settings)
		.values({ key: OMDB_API_KEY_SETTING, value: stored })
		.onConflictDoUpdate({ target: settings.key, set: { value: stored } });

	return Response.json({ success: true });
};

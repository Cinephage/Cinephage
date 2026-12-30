import type { RequestHandler } from './$types';
import { z } from 'zod';
import { requireAdmin } from '#lib/server/auth/authorization.js';
import { parseBody } from '#lib/server/api/validate.js';
import {
	getTraktApp,
	saveTraktApp,
	TraktClient,
	TraktError
} from '#lib/server/trakt/TraktClient.js';

const traktSettingsSchema = z.object({
	/** Empty removes the application. */
	clientId: z.string().trim().max(256).regex(/^\S*$/, 'A client ID has no spaces'),
	/** Empty keeps the stored one. */
	clientSecret: z
		.string()
		.trim()
		.max(256)
		.regex(/^\S*$/, 'A client secret has no spaces')
		.optional()
});

/** GET /api/settings/trakt - the secret itself never leaves the server. */
export const GET: RequestHandler = async (event) => {
	const authError = requireAdmin(event);
	if (authError) return authError;
	const app = await getTraktApp();
	return Response.json({
		clientId: app?.clientId ?? '',
		hasClientSecret: Boolean(app?.clientSecret)
	});
};

/**
 * PUT /api/settings/trakt
 * Set the Trakt client ID and secret.
 */
export const PUT: RequestHandler = async (event) => {
	const authError = requireAdmin(event);
	if (authError) return authError;
	const { clientId, clientSecret } = await parseBody(event.request, traktSettingsSchema);

	if (clientId) {
		try {
			await new TraktClient({ clientId, clientSecret: null }).check();
		} catch (error) {
			// Only a refusal counts: Trakt being down is no reason not to save.
			if (error instanceof TraktError && [401, 403].includes(error.status)) {
				return Response.json(
					{ success: false, error: 'Trakt does not know this client ID' },
					{ status: 400 }
				);
			}
		}
	}

	await saveTraktApp(clientId, clientSecret || null);
	return Response.json({ success: true });
};

import { error } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { requireAdmin } from '#lib/server/auth/authorization.js';
import { requireArrCompatEnabled } from '#lib/server/arr/requireArrCompatEnabled.js';
import { removeBlocklistItemsFromArr } from '#lib/server/arr/blocklistWrite.js';
import { withForwardedApiKey } from '#lib/server/arr/internalFetch.js';

/** DELETE /api/radarr/api/v3/blocklist/bulk - bulk blocklist removal. */
export const DELETE: RequestHandler = async (event) => {
	const disabledError = requireArrCompatEnabled();
	if (disabledError) return disabledError;

	const authError = requireAdmin(event);
	if (authError) return authError;

	const body = await event.request.json().catch(() => ({}));
	const ids = Array.isArray(body?.ids)
		? body.ids.filter((value: unknown): value is number => Number.isInteger(value))
		: [];
	if (ids.length === 0) error(400, 'ids is required');

	await removeBlocklistItemsFromArr(withForwardedApiKey(event), ids);

	return new Response(null, { status: 200 });
};

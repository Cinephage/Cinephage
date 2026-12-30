import type { RequestHandler } from './$types';
import { requireAdmin } from '#lib/server/auth/authorization.js';
import { requireArrCompatEnabled } from '#lib/server/arr/requireArrCompatEnabled.js';
import { handleCommand, listCommands } from '#lib/server/arr/command.js';

/**
 * GET /api/sonarr/api/v3/command
 * The commands received lately, with their status.
 */
export const GET: RequestHandler = async (event) => {
	const disabledError = requireArrCompatEnabled();
	if (disabledError) return disabledError;

	const authError = requireAdmin(event);
	if (authError) return authError;

	return Response.json(listCommands());
};

/** POST /api/sonarr/api/v3/command - see command.ts for which command names actually work. */
export const POST: RequestHandler = async (event) => {
	const disabledError = requireArrCompatEnabled();
	if (disabledError) return disabledError;

	const authError = requireAdmin(event);
	if (authError) return authError;

	const body = await event.request.json().catch(() => ({}));
	return Response.json(handleCommand('Sonarr', body));
};

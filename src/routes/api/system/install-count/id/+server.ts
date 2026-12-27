import { z } from 'zod';
import type { RequestHandler } from './$types';
import { requireAdmin } from '#lib/server/auth/authorization.js';
import { parseBody } from '#lib/server/api/validate.js';
import {
	getInstallCountStatus,
	setInstallCountIdEnabled
} from '#lib/server/install-count/InstallCountService.js';
import {
	InstallCountOptionError,
	installCountOptionErrorStatus
} from '#lib/server/install-count/errors.js';

const idSchema = z.object({ idEnabled: z.boolean() }).strict();

/**
 * PUT /api/system/install-count/id
 * Turn the separate installation ID opt-in on or off. Returns the updated
 * status so the settings preview shows the exact payload.
 */
export const PUT: RequestHandler = async (event) => {
	const authError = requireAdmin(event);
	if (authError) return authError;

	const { idEnabled } = await parseBody(event.request, idSchema);
	try {
		await setInstallCountIdEnabled(idEnabled);
	} catch (error) {
		if (error instanceof InstallCountOptionError) {
			return Response.json(
				{ success: false, error: error.message, code: error.code },
				{ status: installCountOptionErrorStatus(error.code) }
			);
		}
		throw error;
	}

	return Response.json({ success: true, status: await getInstallCountStatus() });
};

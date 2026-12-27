import type { RequestHandler } from './$types';
import { z } from 'zod';
import { requireAdmin } from '#lib/server/auth/authorization.js';
import { parseBody } from '#lib/server/api/validate.js';
import { createFolders } from '#lib/server/setup/media-folders.js';
import { SETUP_FOLDER_KINDS } from '#lib/setup/types.js';

const foldersSchema = z.object({
	folders: z
		.array(
			z.object({
				kind: z.enum(SETUP_FOLDER_KINDS),
				path: z.string().trim().min(1).max(4096),
				monitorFound: z.boolean().optional()
			})
		)
		.min(1)
		.max(SETUP_FOLDER_KINDS.length)
});

/**
 * POST /api/setup/folders
 * Create the chosen folders when they are missing and add them to the library.
 * Each folder has its own result: one that fails does not undo the others.
 */
export const POST: RequestHandler = async (event) => {
	const authError = requireAdmin(event);
	if (authError) return authError;

	const { folders } = await parseBody(event.request, foldersSchema);
	return Response.json({ success: true, results: await createFolders(folders) });
};

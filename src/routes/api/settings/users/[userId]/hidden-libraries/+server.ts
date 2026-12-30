/**
 * PUT /api/settings/users/[userId]/hidden-libraries - the libraries an account
 * does not see: `{ libraryIds }`, replacing what was set. Admin only.
 */

import type { RequestHandler } from './$types.js';
import { z } from 'zod';
import { eq } from 'drizzle-orm';
import { db } from '#lib/server/db/index.js';
import { libraries, user } from '#lib/server/db/schema.js';
import { assertFound, parseBody } from '#lib/server/api/validate.js';
import { requireAdmin } from '#lib/server/auth/authorization.js';
import { ValidationError } from '#lib/errors/index.js';
import { hiddenLibraryIds, setHiddenLibraries } from '#lib/server/library/visibility.js';

const bodySchema = z.object({ libraryIds: z.array(z.string().min(1).max(100)).max(1000) });

/** Choose the libraries a user does not see. */
export const PUT: RequestHandler = async (event) => {
	const authError = requireAdmin(event);
	if (authError) return authError;

	const { userId } = event.params;
	assertFound(
		db.select({ id: user.id }).from(user).where(eq(user.id, userId)).get(),
		'User',
		userId
	);

	const { libraryIds } = await parseBody(event.request, bodySchema);
	const known = new Set(
		db
			.select({ id: libraries.id })
			.from(libraries)
			.all()
			.map((row) => row.id)
	);
	if (libraryIds.some((id) => !known.has(id))) throw new ValidationError('Unknown library');

	setHiddenLibraries(userId, libraryIds);
	return Response.json({ success: true, hiddenLibraryIds: hiddenLibraryIds(userId) });
};

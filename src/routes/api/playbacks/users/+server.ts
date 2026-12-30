/** GET /api/playbacks/users - non-banned account directory for the invite picker. */

import type { RequestHandler } from './$types.js';
import { eq, isNull, or } from 'drizzle-orm';
import { requireAuth } from '#lib/server/auth/authorization.js';
import { db } from '#lib/server/db/index.js';
import { user } from '#lib/server/db/schema.js';

export const GET: RequestHandler = async (event) => {
	const authError = requireAuth(event);
	if (authError) return authError;

	const rows = db
		.select({
			id: user.id,
			name: user.name,
			displayUsername: user.displayUsername,
			username: user.username
		})
		.from(user)
		.where(or(isNull(user.banned), eq(user.banned, 0)))
		.all();

	const users = rows
		.map((row) => ({
			id: row.id,
			name: row.displayUsername || row.name || row.username || 'User'
		}))
		.sort((a, b) => {
			const left = a.name.toLowerCase();
			const right = b.name.toLowerCase();
			if (left < right) return -1;
			if (left > right) return 1;
			if (a.id < b.id) return -1;
			if (a.id > b.id) return 1;
			return 0;
		});

	return Response.json({ users });
};

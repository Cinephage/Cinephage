import { eq } from 'drizzle-orm';
import type { RequestHandler } from './$types.js';
import { NotFoundError, ValidationError } from '#lib/errors/index.js';
import { createChildLogger } from '#lib/logging/index.js';
import { requireAdmin } from '#lib/server/auth/authorization.js';
import { removeTwoFactor } from '#lib/server/auth/two-factor.js';
import { db } from '#lib/server/db/index.js';
import { user } from '#lib/server/db/schema.js';

const logger = createChildLogger({ module: 'TwoFactor', logDomain: 'auth' });

/**
 * DELETE /api/settings/users/[userId]/two-factor
 * Turns two-factor sign-in off for someone who lost access to it. Admins turn
 * their own off from their profile, where the password is asked.
 */
export const DELETE: RequestHandler = async (event) => {
	const authError = requireAdmin(event);
	if (authError) return authError;

	const { userId } = event.params;
	if (userId === event.locals.user?.id) {
		throw new ValidationError('Turn off your own two-factor sign-in from your profile');
	}
	const known = db.select({ id: user.id }).from(user).where(eq(user.id, userId)).get();
	if (!known) throw new NotFoundError('User', userId);

	removeTwoFactor(userId);
	logger.info({ userId, by: event.locals.user?.id }, '[Auth] An admin turned two-factor off');
	return Response.json({ success: true });
};

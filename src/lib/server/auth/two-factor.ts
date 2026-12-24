import { and, eq, like } from 'drizzle-orm';
import { db } from '#lib/server/db/index.js';
import { twoFactor, user, verification } from '#lib/server/db/schema.js';

/**
 * Takes two-factor off an account without its password, for an admin helping
 * someone who lost both their phone and their recovery codes. The browsers that
 * were trusted are forgotten too, so that they are asked once it is back on.
 */
export function removeTwoFactor(userId: string): void {
	db.transaction((tx) => {
		tx.delete(twoFactor).where(eq(twoFactor.userId, userId)).run();
		tx.update(user).set({ twoFactorEnabled: 0 }).where(eq(user.id, userId)).run();
		tx.delete(verification)
			.where(and(eq(verification.value, userId), like(verification.identifier, 'trust-device-%')))
			.run();
	});
}

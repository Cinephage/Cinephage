import type { PageServerLoad } from './$types';
import { asc, eq } from 'drizzle-orm';
import { db } from '#lib/server/db/index.js';
import { user, userMediaServerLinks } from '#lib/server/db/schema.js';
import { requireAdminPage } from '#lib/server/auth/authorization.js';
import { listCalendarFeedUsage } from '#lib/server/auth/api-keys.js';
import { mediaServerLinkService } from '#lib/server/mediaServerLink/MediaServerLinkService.js';
import { getSystemSettingsService } from '#lib/server/settings/SystemSettingsService.js';
import { getOidcSettingsView } from '#lib/server/auth/oidc-config.js';

export const load: PageServerLoad = async ({ locals }) => {
	requireAdminPage(locals);

	const users = await db
		.select({
			id: user.id,
			username: user.username,
			displayUsername: user.displayUsername,
			email: user.email,
			role: user.role,
			banned: user.banned,
			banReason: user.banReason,
			banExpires: user.banExpires,
			createdAt: user.createdAt,
			image: user.image,
			mediaServerId: userMediaServerLinks.serverId
		})
		.from(user)
		.leftJoin(userMediaServerLinks, eq(userMediaServerLinks.userId, user.id))
		.orderBy(asc(user.createdAt));

	const calendarFeedByUser = new Map(listCalendarFeedUsage().map((row) => [row.userId, row]));

	const [plexSignInEnabled, plexNewUserSignIn, oidc] = await Promise.all([
		mediaServerLinkService.hasPlexSignInServer(),
		getSystemSettingsService().getPlexNewUserSignIn(),
		getOidcSettingsView()
	]);

	return {
		plexSignInEnabled,
		plexNewUserSignIn,
		oidc,
		users: users.map((row) => ({
			...row,
			calendarFeed: calendarFeedByUser.get(row.id) ?? null
		}))
	};
};

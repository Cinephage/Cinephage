import type { PageServerLoad } from './$types';
import { error } from '@sveltejs/kit';
import { count, eq } from 'drizzle-orm';
import { db } from '#lib/server/db/index.js';
import { user } from '#lib/server/db/schema.js';
import { requireAdminPage } from '#lib/server/auth/authorization.js';
import { auth } from '#lib/server/auth/index.js';
import { hasLocalPassword } from '#lib/server/auth/local-login.js';
import { mediaServerLinkService } from '#lib/server/mediaServerLink/MediaServerLinkService.js';
import { getLibraryEntityService } from '#lib/server/library/LibraryEntityService.js';
import { hiddenLibraryIds } from '#lib/server/library/visibility.js';

export const load: PageServerLoad = async ({ locals, params, request }) => {
	requireAdminPage(locals);

	const [profile] = await db
		.select({
			id: user.id,
			username: user.username,
			displayUsername: user.displayUsername,
			name: user.name,
			email: user.email,
			role: user.role,
			banned: user.banned,
			banReason: user.banReason,
			banExpires: user.banExpires,
			createdAt: user.createdAt,
			image: user.image,
			lastActiveAt: user.lastActiveAt,
			twoFactorEnabled: user.twoFactorEnabled
		})
		.from(user)
		.where(eq(user.id, params.id))
		.limit(1);

	if (!profile) {
		throw error(404, 'User not found');
	}

	// Total admin count feeds the last-admin guard in the UI.
	const [{ value: adminCount }] = await db
		.select({ value: count() })
		.from(user)
		.where(eq(user.role, 'admin'));

	// Sessions through the admin plugin so per-session revocation uses the
	// same rows the plugin issued. The plugin checks the admin permission
	// against the requesting session. Raw session tokens never leave the
	// server: they are live bearer credentials, so the page only gets the
	// opaque row id (revocation resolves the token server-side).
	const sessionsResult = await auth.api.listUserSessions({
		body: { userId: profile.id },
		headers: request.headers
	});

	const currentSessionId = locals.session?.id ?? null;
	const sessions = (sessionsResult.sessions ?? [])
		.map((row) => ({
			id: row.id,
			userAgent: row.userAgent,
			ipAddress: row.ipAddress,
			createdAt: row.createdAt,
			expiresAt: row.expiresAt,
			current: row.id === currentSessionId
		}))
		.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());

	// Admins see every library, so there is nothing to choose for them.
	const libraryChoices =
		profile.role === 'admin'
			? []
			: await getLibraryEntityService().listLibraries({ includeSystem: true });

	return {
		profile,
		libraries: libraryChoices.map(({ id, name, mediaType }) => ({ id, name, mediaType })),
		hiddenLibraryIds: hiddenLibraryIds(profile.id),
		sessions,
		adminCount,
		mediaLinks: await mediaServerLinkService.getLinks(profile.id),
		hasPassword: await hasLocalPassword(profile.id),
		linkableServers: await mediaServerLinkService.getLinkableServers()
	};
};

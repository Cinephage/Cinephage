/**
 * Accounts an admin can assign a smart list to, or pick as the owner of a
 * listening list. One helper so the create page, edit page and list index
 * agree on how an owner is named.
 */
import { asc } from 'drizzle-orm';
import { db } from '#lib/server/db/index.js';
import { user } from '#lib/server/db/schema.js';

export interface SmartListOwnerOption {
	id: string;
	name: string;
	email: string;
	/** 'admin' or 'user'; the hub shows it next to an owner's lists. */
	role: string;
}

export async function listSmartListOwners(): Promise<SmartListOwnerOption[]> {
	const rows = await db
		.select({
			id: user.id,
			name: user.name,
			username: user.username,
			email: user.email,
			role: user.role
		})
		.from(user)
		.orderBy(asc(user.createdAt));
	return rows.map((row) => ({
		id: row.id,
		name: row.username || row.name || row.email,
		email: row.email,
		role: row.role === 'admin' ? 'admin' : 'user'
	}));
}

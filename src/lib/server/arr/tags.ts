/**
 * Radarr/Sonarr-compatible `tag` list.
 *
 * Cinephage has no tags of its own on movies and series, so a tag here is only
 * a label a client created, kept next to its integer ID in the surrogate ID
 * table. The list exists because clients depend on it: with "Tag Requests" on,
 * Seerr creates a tag per user and fails the whole request when it cannot.
 * Tags sent along with a movie or a series are not stored on it.
 */

import { asc, eq } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '#lib/server/db/index.js';
import { arrIdMappings } from '#lib/server/db/schema.js';
import { getOrAssignArrId } from './ArrIdMappingService.js';

export interface ArrTag {
	id: number;
	label: string;
}

export const arrTagSchema = z.object({ label: z.string().trim().min(1).max(255) });

/** GET /tag, the same list for both apps. */
export async function buildTags(): Promise<ArrTag[]> {
	return db
		.select({ id: arrIdMappings.id, label: arrIdMappings.entityId })
		.from(arrIdMappings)
		.where(eq(arrIdMappings.entityType, 'tag'))
		.orderBy(asc(arrIdMappings.id));
}

/**
 * POST /tag. Labels are kept in lower case as Radarr and Sonarr do, and a label
 * that exists already gives its tag back.
 */
export async function createTag(input: z.infer<typeof arrTagSchema>): Promise<ArrTag> {
	const label = input.label.toLowerCase();
	return { id: await getOrAssignArrId('tag', label), label };
}

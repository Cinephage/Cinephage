/**
 * Pattern Config Service
 *
 * Reads and writes library_pattern_config rows, seeds the global default
 * row on first run, and compiles them into CompiledPatterns for the scanner.
 */

import { db } from '#lib/server/db/index.js';
import { libraryPatternConfig } from '#lib/server/db/schema.js';
import { eq } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import {
	DEFAULT_BONUS_FOLDER_NAMES,
	DEFAULT_BONUS_FILE_PATTERNS,
	buildBonusPatterns
} from '#lib/server/library/patterns/PatternRecognitionService.js';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type PatternRow = typeof libraryPatternConfig.$inferSelect;
export type PatternRowInsert = typeof libraryPatternConfig.$inferInsert;

export interface UpdatePatternConfigInput {
	ignoreDefaultsEnabled?: boolean;
	ignoreUserPatterns?: string[];
	bonusPatterns?: string[];
	structureMode?: string | null;
	structureConfig?: Record<string, unknown> | null;
}

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

/**
 * Get (or create) the global default pattern config.
 * Seeds defaults on first run.
 */
export async function getOrCreateGlobalPatternConfig(): Promise<PatternRow> {
	const existing = await db
		.select()
		.from(libraryPatternConfig)
		.where(eq(libraryPatternConfig.scope, 'global'))
		.limit(1)
		.get();

	if (existing) return existing;

	const id = randomUUID();
	const now = new Date().toISOString();
	const defaults: PatternRowInsert = {
		id,
		libraryId: null,
		scope: 'global',
		ignoreDefaultsEnabled: true,
		ignoreUserPatterns: [],
		bonusPatterns: buildBonusPatterns(DEFAULT_BONUS_FOLDER_NAMES, DEFAULT_BONUS_FILE_PATTERNS),
		structureMode: null,
		structureConfig: null,
		createdAt: now,
		updatedAt: now
	};

	await db.insert(libraryPatternConfig).values(defaults).onConflictDoNothing();

	return (await db
		.select()
		.from(libraryPatternConfig)
		.where(eq(libraryPatternConfig.scope, 'global'))
		.limit(1)
		.get())!;
}

/**
 * Get pattern config for a specific library (or null if none).
 */
export async function getLibraryPatternConfig(libraryId: string): Promise<PatternRow | null> {
	return (
		(await db
			.select()
			.from(libraryPatternConfig)
			.where(eq(libraryPatternConfig.libraryId, libraryId))
			.limit(1)
			.get()) ?? null
	);
}

/**
 * Create or update a library-specific pattern config.
 */
export async function saveLibraryPatternConfig(
	libraryId: string,
	input: UpdatePatternConfigInput
): Promise<PatternRow> {
	const existing = await getLibraryPatternConfig(libraryId);
	const now = new Date().toISOString();

	if (existing) {
		await db
			.update(libraryPatternConfig)
			.set({ ...input, updatedAt: now })
			.where(eq(libraryPatternConfig.id, existing.id));

		return (await getLibraryPatternConfig(libraryId))!;
	}

	const id = randomUUID();
	const row: PatternRowInsert = {
		id,
		libraryId,
		scope: 'library',
		ignoreDefaultsEnabled: input.ignoreDefaultsEnabled ?? true,
		ignoreUserPatterns: input.ignoreUserPatterns ?? [],
		bonusPatterns: input.bonusPatterns ?? [],
		structureMode: input.structureMode ?? null,
		structureConfig: input.structureConfig ?? null,
		createdAt: now,
		updatedAt: now
	};

	await db.insert(libraryPatternConfig).values(row);
	return (await getLibraryPatternConfig(libraryId))!;
}

/**
 * Update the global pattern config.
 */
export async function updateGlobalPatternConfig(
	input: UpdatePatternConfigInput
): Promise<PatternRow> {
	const existing = await getOrCreateGlobalPatternConfig();
	const now = new Date().toISOString();

	await db
		.update(libraryPatternConfig)
		.set({ ...input, updatedAt: now })
		.where(eq(libraryPatternConfig.id, existing.id));

	return (await getOrCreateGlobalPatternConfig())!;
}

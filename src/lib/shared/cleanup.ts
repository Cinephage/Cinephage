import { z } from 'zod';

/** What a rule looks at, and deletes one by one: movies, episode files, whole series. */
export const CLEANUP_SCOPES = ['movie', 'episode', 'series'] as const;
export type CleanupScope = (typeof CLEANUP_SCOPES)[number];
export type CleanupKind = CleanupScope;

/**
 * - watched: somebody watched it, and nobody played it since
 * - unwatched: nobody ever started it
 */
export const CLEANUP_CONDITIONS = ['watched', 'unwatched'] as const;
export type CleanupCondition = (typeof CLEANUP_CONDITIONS)[number];

/**
 * - files: delete the files and keep the title, no longer looked for
 * - title: delete the files and remove the title from the library
 */
export const CLEANUP_ACTIONS = ['files', 'title'] as const;
export type CleanupAction = (typeof CLEANUP_ACTIONS)[number];

/**
 * Why a title that matches a rule is left alone:
 * - kept: somebody marked it to be kept
 * - favorite: it is a favorite of somebody on the media server
 * - seeding: a torrent client still has it
 * - downloading: a download for it is in the queue
 * - shared: its file is also in another folder, so deleting it frees nothing
 * - missing: its file cannot be found right now
 * - read_only: its folder is read-only
 * - continuing: the series is not over, and the rule would remove it
 */
export type CleanupBlocker =
	| 'kept'
	| 'favorite'
	| 'seeding'
	| 'downloading'
	| 'shared'
	| 'missing'
	| 'read_only'
	| 'continuing';

const criteria = {
	scope: z.enum(CLEANUP_SCOPES),
	condition: z.enum(CLEANUP_CONDITIONS),
	days: z.number().int().min(1).max(3650),
	action: z.enum(CLEANUP_ACTIONS),
	libraryId: z.string().min(1).max(100).nullable()
};

const consistent = {
	check: ({ scope, condition, action }: { scope: string; condition: string; action: string }) =>
		scope !== 'episode' || (condition === 'watched' && action === 'files'),
	message: 'Episodes can only be deleted once watched, and never remove their series'
};

/** What decides which titles a rule deletes. */
export const cleanupCriteriaSchema = z
	.object(criteria)
	.refine(consistent.check, consistent.message);
export type CleanupCriteria = z.infer<typeof cleanupCriteriaSchema>;

export const cleanupRuleSchema = z
	.object({
		...criteria,
		name: z.string().trim().min(1).max(100),
		/** At least a day: nothing is ever deleted without having been announced. */
		graceDays: z.number().int().min(1).max(90)
	})
	.refine(consistent.check, consistent.message);
export type CleanupRuleInput = z.infer<typeof cleanupRuleSchema>;

export interface CleanupRule extends CleanupRuleInput {
	id: string;
	enabled: boolean;
}

export interface CleanupMatch {
	kind: CleanupKind;
	/** The movie, the series, or the episode file. */
	targetId: string;
	/** The movie or series it belongs to. */
	mediaId: string;
	title: string;
	size: number;
	/** When somebody last played it; null when nobody did. */
	lastPlayedAt: string | null;
	blocker: CleanupBlocker | null;
}

export interface CleanupItem {
	id: string;
	kind: CleanupKind;
	mediaId: string;
	title: string;
	size: number;
	dueAt: string;
	deletedAt: string | null;
}

export interface CleanupKeep {
	kind: 'movie' | 'series';
	mediaId: string;
	title: string;
}

export interface CleanupOverview {
	rules: CleanupRule[];
	/** Announced and not deleted yet, the next one first. */
	scheduled: CleanupItem[];
	/** Deleted lately, the last one first. */
	deleted: CleanupItem[];
	keeps: CleanupKeep[];
	libraries: { id: string; name: string; mediaType: 'movie' | 'tv' }[];
	/** False: only what is played in Cinephage itself is known. */
	hasMediaServer: boolean;
}

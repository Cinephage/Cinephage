import { z } from 'zod';

export type ArrApp = 'radarr' | 'sonarr';
export const ARR_APP_NAMES: Record<ArrApp, string> = { radarr: 'Radarr', sonarr: 'Sonarr' };

const connection = {
	url: z
		.string()
		.trim()
		.url()
		.refine((url) => /^https?:/i.test(url), 'Only http and https addresses are supported'),
	apiKey: z.string().trim().min(1).max(200)
};

/** Where the app is. Only used for the request at hand: never stored. */
export const arrConnectionSchema = z.object(connection);
export type ArrConnection = z.infer<typeof arrConnectionSchema>;

export const arrImportSchema = z.object({
	...connection,
	/** Root folders to add, with the path Cinephage sees them under. */
	folders: z.array(z.object({ path: z.string().min(1), target: z.string().trim().min(1) })),
	/** Download clients to add. The app does not give their passwords away. */
	clients: z.array(z.object({ id: z.number().int(), secret: z.string().max(500).optional() })),
	/** Quality profiles to add, with the custom formats they score. */
	profiles: z.array(z.number().int()),
	/** Whether to add the movies or shows of the folders above. */
	titles: z.boolean()
});
export type ArrImportRequest = z.infer<typeof arrImportSchema>;

/** Why a custom format has no equivalent here. */
export type ArrFormatIssue =
	'original_language' | 'language' | 'pattern' | 'combination' | 'quality' | 'condition';

export interface ArrFolderPlan {
	path: string;
	/** How many movies or shows are in it. */
	titles: number;
	exists: boolean;
}

export interface ArrClientPlan {
	id: number;
	name: string;
	implementation: string;
	address: string;
	status: 'new' | 'exists' | 'unsupported';
	/** It has a password or an API key, which has to be typed in again. */
	needsSecret: boolean;
}

export interface ArrProfilePlan {
	id: number;
	name: string;
	titles: number;
	/** A profile of that name is there already: it is used as it is. */
	exists: boolean;
	/** How many of its custom formats come along. */
	formats: number;
	/** The custom formats it scores that cannot be translated. */
	skippedFormats: { name: string; issue: ArrFormatIssue }[];
}

export interface ArrImportPreview {
	app: ArrApp;
	version: string;
	folders: ArrFolderPlan[];
	clients: ArrClientPlan[];
	profiles: ArrProfilePlan[];
	titles: { total: number; existing: number };
}

export interface ArrImportProblem {
	name: string;
	reason: string;
}

export interface ArrImportReport {
	formats: number;
	profiles: number;
	clients: number;
	folders: number;
	titles: number;
	/** Titles that were in the library already: they are left as they are. */
	existingTitles: number;
	/** Episodes switched off because Sonarr has none of their numbers, if there are any. */
	unknownEpisodes?: number;
	problems: ArrImportProblem[];
}

export interface ArrImportStatus {
	running: boolean;
	app: ArrApp | null;
	/** Titles handled so far, out of `total`. */
	done: number;
	total: number;
	report: ArrImportReport | null;
	/** What stopped the import, when something did. */
	error: string | null;
}

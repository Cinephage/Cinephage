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

/** The naming settings that Radarr or Sonarr have too, by their name here. */
export const ARR_NAMING_KEYS = [
	'movieFolderFormat',
	'movieFileFormat',
	'seriesFolderFormat',
	'seasonFolderFormat',
	'episodeFileFormat',
	'dailyEpisodeFormat',
	'animeEpisodeFormat',
	'colonReplacement',
	'multiEpisodeStyle',
	'specialsFolder'
] as const;
export type ArrNamingKey = (typeof ARR_NAMING_KEYS)[number];

export const arrImportSchema = z.object({
	...connection,
	/** Root folders to add, with the path Cinephage sees them under. */
	folders: z.array(z.object({ path: z.string().min(1), target: z.string().trim().min(1) })),
	/** Download clients to add. The app does not give their passwords away. */
	clients: z.array(z.object({ id: z.number().int(), secret: z.string().max(500).optional() })),
	/** Quality profiles to add, with the custom formats they score. */
	profiles: z.array(z.number().int()),
	/** Naming settings to take over, in place of the ones here. */
	naming: z.array(z.enum(ARR_NAMING_KEYS)).default([]),
	/** Delay profiles to add, and to give to the titles the app uses them for. */
	delays: z.array(z.number().int()).default([]),
	/** Whether to block the releases the app blocks. */
	blocklist: z.boolean().default(false),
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

export interface ArrNamingPlan {
	key: ArrNamingKey;
	/** What the app has. */
	source: string;
	/** What it becomes here; null without an equivalent. */
	target: string | null;
	status: 'new' | 'exists' | 'unsupported';
	/** Tokens with no equivalent: the format goes without them. */
	dropped: string[];
	/** What is there too, but comes out another way. */
	changed: string[];
	/** A name made with all the naming settings of the app. */
	example: string | null;
}

/** What of a delay profile does not work the same way here. */
export type ArrDelayIssue = 'preferred' | 'protocol_off' | 'highest_quality' | 'score';

export interface ArrDelayPlan {
	id: number;
	name: string;
	/** In minutes. */
	usenetDelay: number;
	torrentDelay: number;
	/** How many titles the app uses it for. */
	titles: number;
	/** It was imported already, and is left as it is. */
	exists: boolean;
	issues: ArrDelayIssue[];
}

export interface ArrBlocklistPlan {
	total: number;
	/** Those of titles that are in the library by now. */
	known: number;
}

export interface ArrImportPreview {
	app: ArrApp;
	version: string;
	folders: ArrFolderPlan[];
	clients: ArrClientPlan[];
	profiles: ArrProfilePlan[];
	/** False when the app keeps the names of the files as they are. */
	renames: boolean;
	naming: ArrNamingPlan[];
	delays: ArrDelayPlan[];
	blocklist: ArrBlocklistPlan;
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
	/** Naming settings that changed. */
	naming: number;
	delays: number;
	/** Blocked releases that were added. */
	blocked: number;
	/** Blocked releases of titles that are not in the library. */
	skippedBlocks: number;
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

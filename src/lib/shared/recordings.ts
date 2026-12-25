/** Live TV recordings, as the server and the pages both see them. */

import { z } from 'zod';

export type RecordingStatus = 'scheduled' | 'recording' | 'completed' | 'failed' | 'cancelled';

/** Why nothing, or not all of it, was recorded. Any other text comes from the provider. */
export const RECORDING_PROBLEMS = [
	/** Every stream the account allows is taken: it starts as soon as one ends. */
	'busy',
	/** Cinephage was not running at that time. */
	'missed',
	'no_folder',
	'disk_full',
	/** The channel left the lineup. */
	'no_channel',
	/** The channel answered, but sent nothing. */
	'no_data'
] as const;
export type RecordingProblem = (typeof RECORDING_PROBLEMS)[number];

export interface Recording {
	id: string;
	lineupItemId: string | null;
	ruleId: string | null;
	channelName: string;
	title: string;
	episode: string | null;
	episodeTitle: string | null;
	description: string | null;
	startTime: string;
	endTime: string;
	status: RecordingStatus;
	fileName: string | null;
	size: number;
	cuts: number;
	error: string | null;
	/** More programmes at the same time than the account has streams. */
	conflict: boolean;
}

export interface RecordingRule {
	id: string;
	lineupItemId: string;
	channelName: string;
	title: string;
}

export const recordingSettingsSchema = z.object({
	/** Where recordings go. Nothing can be recorded without it. */
	folder: z.string().trim().max(1000).default(''),
	/** Minutes recorded before the announced start and after the announced end. */
	startEarly: z.number().int().min(0).max(60).default(2),
	endLate: z.number().int().min(0).max(180).default(10)
});
export type RecordingSettings = z.infer<typeof recordingSettingsSchema>;

export interface RecordingOverview {
	recordings: Recording[];
	rules: RecordingRule[];
	settings: RecordingSettings;
}

const lineupItemId = z.string().min(1);

/** A programme of the guide, or any channel between two times. */
export const recordingRequestSchema = z.union([
	z.object({
		lineupItemId,
		programId: z.string().min(1),
		/** Also every later airing of this title on the channel. */
		everyAiring: z.boolean().default(false)
	}),
	z
		.object({
			lineupItemId,
			title: z.string().trim().max(200).default(''),
			startTime: z.iso.datetime(),
			endTime: z.iso.datetime()
		})
		.refine(({ startTime, endTime }) => {
			const length = Date.parse(endTime) - Date.parse(startTime);
			return length > 0 && length <= 24 * 60 * 60 * 1000;
		}, 'The end must be after the start, by a day at most')
]);
export type RecordingRequest = z.input<typeof recordingRequestSchema>;

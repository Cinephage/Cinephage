/**
 * Why a release was grabbed. Stored on the queue row at grab time and copied to
 * download history, so the Activity page can show and filter on it.
 */
export const GRAB_REASONS = [
	'missing', // Wanted and not in the library yet
	'new_episode', // Found by the new-episode check shortly after airing
	'upgrade', // Better copy of something already in the library
	'cutoff_unmet', // Existing file is below the profile's cutoff
	'manual', // A user picked the release or started the search
	'arr_push' // Pushed by an external app through the Radarr/Sonarr API
] as const;

export type GrabReason = (typeof GRAB_REASONS)[number];

export function isGrabReason(value: unknown): value is GrabReason {
	return GRAB_REASONS.includes(value as GrabReason);
}

/** Older code spells the cutoff search both ways in monitoring_history.task_type. */
export function grabReasonFromTaskType(taskType: string | null | undefined): GrabReason | null {
	if (taskType === 'cutoffUnmet') return 'cutoff_unmet';
	return isGrabReason(taskType) ? taskType : null;
}

/** Every monitoring_history.task_type that stands for the given reason. */
export function taskTypesForGrabReason(reason: GrabReason): string[] {
	return reason === 'cutoff_unmet' ? ['cutoff_unmet', 'cutoffUnmet'] : [reason];
}

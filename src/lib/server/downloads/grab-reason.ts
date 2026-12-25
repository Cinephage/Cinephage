import type { GrabReason } from '#lib/types/grab-reason.js';

interface GrabOrigin {
	grabReason?: GrabReason;
	isAutomatic?: boolean;
	source?: string;
}

/**
 * The reason that is known before the release is evaluated: the one the search
 * passed in, or the one its origin implies. Undefined for an automatic grab
 * whose search named none; see resolveGrabReason.
 */
export function originGrabReason(origin: GrabOrigin): GrabReason | undefined {
	if (origin.grabReason) return origin.grabReason;
	if (origin.source === 'arr_push') return 'arr_push';
	return origin.isAutomatic ? undefined : 'manual';
}

/** The final reason, once it is known whether the release replaces a file. */
export function resolveGrabReason(origin: GrabOrigin, isUpgrade: boolean): GrabReason {
	return originGrabReason(origin) ?? (isUpgrade ? 'upgrade' : 'missing');
}

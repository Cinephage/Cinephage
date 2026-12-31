/** Pure timeline constants and helpers for the playback context state machine. */

export const MAX_SECONDS = 604_800;
export const DEFAULT_PING_MS = 500;
export const MAX_PING_MS = 10_000;
export const DEFAULT_WAIT_TIMEOUT_MS = 30_000;
export const PROGRESS_TICK_MS = 15_000;
export const ORPHAN_TIMEOUT_MS = 90_000;
export const ORPHAN_CONNECTION_EPSILON_MS = 1000;
export const WAIT_TOLERANCE_SEC = 0.5;
export const CATCH_UP_TOLERANCE_SEC = 60;
export const WHEN_TOLERANCE_MS = 2000;
export const DEFAULT_MARGIN_MS = 500;

export function clampPosition(seconds: number): number {
	if (!Number.isFinite(seconds)) return 0;
	return Math.min(Math.max(0, seconds), MAX_SECONDS);
}

export function positionAt(
	state: 'idle' | 'playing' | 'paused' | 'waiting',
	positionSec: number,
	anchorAt: number,
	now: number
): number {
	const value =
		state === 'playing' ? positionSec + Math.max(0, now - anchorAt) / 1000 : positionSec;
	return clampPosition(value);
}

export function computeMargin(
	pings: number[],
	defaultPingMs: number,
	marginMs?: number | ((maxPingMs: number) => number)
): number {
	const valid = pings.filter((ping) => Number.isFinite(ping));
	const maxPing = valid.length > 0 ? Math.max(...valid) : defaultPingMs;
	if (typeof marginMs === 'function') return marginMs(maxPing);
	if (typeof marginMs === 'number') return marginMs;
	return Math.max(2 * maxPing, DEFAULT_MARGIN_MS);
}

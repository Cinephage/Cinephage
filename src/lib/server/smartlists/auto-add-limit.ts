/**
 * The per-list auto-add cap. One definition for every smart list kind; the
 * column defaults to 10 and the editor allows up to 500. Older rows created
 * before the column read as the default.
 */
export const DEFAULT_AUTO_ADD_LIMIT = 10;
export const MAX_AUTO_ADD_LIMIT = 500;

export function autoAddLimitFor(list: { autoAddLimit?: number | null }): number {
	const raw = list.autoAddLimit;
	if (typeof raw !== 'number' || !Number.isFinite(raw)) return DEFAULT_AUTO_ADD_LIMIT;
	return Math.min(Math.max(Math.round(raw), 1), MAX_AUTO_ADD_LIMIT);
}

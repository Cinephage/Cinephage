/** The format scores of a built-in profile, between the defaults in the code and the database. */

type FormatScores = Record<string, number>;

/**
 * What to store when an admin saves the scores of a built-in profile.
 *
 * A default without a stored score counts as new (see `newDefaultScores`). A score
 * the admin removed is therefore stored as 0, or it would be offered again. No
 * scores at all is a reset to the defaults.
 */
export function builtInScoresToStore(
	defaults: FormatScores,
	stored: FormatScores,
	submitted: FormatScores
): FormatScores {
	if (Object.keys(submitted).length === 0) return { ...defaults };

	const removed = Object.keys(stored).filter((id) => id in defaults && !(id in submitted));
	return { ...submitted, ...Object.fromEntries(removed.map((id) => [id, 0])) };
}

/**
 * Default scores an app update brought that this installation does not have yet.
 *
 * They are offered to the admin, never applied on their own: a changed score can
 * make other releases win over files in the library, and so download them again.
 */
export function newDefaultScores(defaults: FormatScores, stored: FormatScores): FormatScores {
	return Object.fromEntries(
		Object.entries(defaults).filter(([id, score]) => score !== 0 && !(id in stored))
	);
}

/**
 * Which stored scores still count as brought by an update once `after` is saved.
 *
 * One the admin sets by hand is their own. A reset takes over the defaults that
 * were still on offer, so these count as accepted.
 */
export function acceptedAfterSave(
	accepted: string[] | null | undefined,
	defaults: FormatScores,
	before: FormatScores,
	after: FormatScores,
	isReset: boolean
): string[] {
	const kept = (accepted ?? []).filter((id) => id in after && after[id] === before[id]);
	// Without any score before, there is nothing the new ones could be compared with.
	if (!isReset || Object.keys(before).length === 0) return kept;
	return [...new Set([...kept, ...Object.keys(newDefaultScores(defaults, before))])];
}

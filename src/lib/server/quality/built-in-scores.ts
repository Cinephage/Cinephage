/** The format scores of a built-in profile, between the defaults in the code and the database. */

type FormatScores = Record<string, number>;

/**
 * What to store when an admin saves the scores of a built-in profile.
 *
 * The startup sync fills in the default of every format without a stored score.
 * A score the admin removed is therefore stored as 0, or it would be back after
 * the next restart. No scores at all is a reset to the defaults.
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

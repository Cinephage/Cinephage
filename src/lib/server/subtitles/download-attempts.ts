/**
 * How many subtitle candidates one requirement may try before the search
 * gives up.
 *
 * A failed download says nothing about the next candidate: a season pack that
 * holds no entry for the episode, an archive that will not open, a provider
 * that answered with an error. So the search falls through to the next
 * candidate - but each attempt is a provider download, which costs a hit on
 * the provider and its patience. The bound is a language setting
 * (`maxDownloadAttempts`) because that trade-off belongs to the instance
 * owner, not to the code; these are its defaults and limits.
 */

/** Fewest attempts an instance may configure: one, i.e. today's old behaviour. */
export const MIN_DOWNLOAD_ATTEMPTS = 1;

/** Most attempts an instance may configure. */
export const MAX_DOWNLOAD_ATTEMPTS = 10;

/** Attempts used when the setting is absent or out of range. */
export const DEFAULT_DOWNLOAD_ATTEMPTS = 3;

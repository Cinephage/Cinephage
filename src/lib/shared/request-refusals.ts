/**
 * Refusals that can also end up as the stored failure reason of a request,
 * which the UI recognizes by these texts to translate them.
 */
export const REQUEST_REFUSALS = {
	not_listed: 'The metadata source does not list the requested season or episode yet',
	ordering_unresolved:
		'This series uses another episode order, and the request could not be matched to its episodes',
	refresh_running: 'The series is being refreshed, try again in a moment'
} as const;

export type RequestRefusalCode = keyof typeof REQUEST_REFUSALS;

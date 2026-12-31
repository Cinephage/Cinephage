import * as m from '#lib/paraglide/messages.js';
import { REQUEST_REFUSALS } from '#lib/shared/request-refusals.js';

/** The translated text of a stored failure reason, null for any other one. */
export function translatedRefusal(reason: string | null | undefined): string | null {
	switch (reason) {
		case REQUEST_REFUSALS.not_listed:
			return m.requests_errorNotListed();
		case REQUEST_REFUSALS.ordering_unresolved:
			return m.requests_errorOrdering();
		case REQUEST_REFUSALS.refresh_running:
			return m.requests_errorRefreshing();
		default:
			return null;
	}
}

import * as m from '#lib/paraglide/messages.js';

export function getGrabErrorMessage(errorCode?: string, error?: string): string {
	switch (errorCode) {
		case 'NNTP_NOT_CONFIGURED':
			return m.search_grabError_nntpMissing();
		case 'NNTP_NOT_ENABLED':
			return m.search_grabError_nntpDisabled();
		case 'NNTP_UNAVAILABLE':
			return m.search_grabError_nntpUnavailable();
		case 'NO_ENABLED_DOWNLOAD_CLIENT':
			return m.search_grabError_noClient();
		default:
			return error || m.search_grabError_generic();
	}
}

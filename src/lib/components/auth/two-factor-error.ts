import * as m from '#lib/paraglide/messages.js';

/** What went wrong with a code or a password, from a better-auth answer. */
export function twoFactorError(error: {
	status?: number;
	code?: string;
	message?: string;
}): string {
	switch (error.code) {
		case 'INVALID_CODE':
			return m.twoFactor_wrongCode();
		case 'INVALID_BACKUP_CODE':
			return m.twoFactor_wrongRecoveryCode();
		case 'INVALID_PASSWORD':
			return m.twoFactor_wrongPassword();
		case 'ACCOUNT_TEMPORARILY_LOCKED':
			return m.twoFactor_locked();
	}
	if (error.status === 429) return m.twoFactor_tooFast();
	return error.message || m.login_unexpectedError();
}

import { fail, redirect } from '@sveltejs/kit';
import { auth } from '#lib/server/auth/auth.js';
import {
	allowResetRequest,
	findResetCandidate,
	isPasswordResetAvailable
} from '#lib/server/auth/password-reset.js';
import { getRateLimitKey } from '#lib/server/rate-limit.js';
import { withBase } from '#lib/paths.js';
import { createChildLogger } from '#lib/logging/index.js';
import type { Actions, PageServerLoad } from './$types.js';

const logger = createChildLogger({ module: 'PasswordReset', logDomain: 'system' });

export const load: PageServerLoad = async () => {
	if (!(await isPasswordResetAvailable())) {
		throw redirect(302, withBase('/login'));
	}
	return {};
};

export const actions: Actions = {
	default: async (event) => {
		const form = await event.request.formData();
		const identifier = String(form.get('identifier') ?? '').trim();
		if (!identifier) return fail(400, { missing: true, identifier });

		if (!allowResetRequest(getRateLimitKey(event, 'password-reset'))) {
			return fail(429, { rateLimited: true, identifier });
		}

		// Same answer, after the same time, whether or not the account exists,
		// has a real address or is cooling down: the lookup and the send run
		// after the response, so the page tells no one which usernames exist.
		void requestReset(identifier, event.request.headers);

		return { sent: true };
	}
};

async function requestReset(identifier: string, headers: Headers): Promise<void> {
	try {
		const candidate = await findResetCandidate(identifier);
		if (!candidate || !(await isPasswordResetAvailable())) return;
		// No redirectTo: the link is built from the configured address in
		// password-reset.ts, never from this request's origin.
		await auth.api.requestPasswordReset({ body: { email: candidate.email }, headers });
	} catch (error) {
		logger.warn(
			{ error: error instanceof Error ? error.message : String(error) },
			'[PasswordReset] Reset request failed'
		);
	}
}

import { fail, redirect } from '@sveltejs/kit';
import { APIError } from 'better-auth/api';
import { auth } from '#lib/server/auth/auth.js';
import { withBase } from '#lib/paths.js';
import { PASSWORD_MAX_LENGTH, PASSWORD_MIN_LENGTH } from '#lib/auth/password-policy.js';
import { createChildLogger } from '#lib/logging/index.js';
import type { Actions, PageServerLoad } from './$types.js';

const logger = createChildLogger({ module: 'PasswordReset', logDomain: 'system' });

export const load: PageServerLoad = async ({ url }) => {
	const token = url.searchParams.get('token');
	return { token: token && /^[A-Za-z0-9_-]{8,128}$/.test(token) ? token : null };
};

export const actions: Actions = {
	default: async ({ request }) => {
		const form = await request.formData();
		const token = String(form.get('token') ?? '');
		const password = String(form.get('password') ?? '');
		const confirm = String(form.get('confirm') ?? '');

		if (!token) return fail(400, { invalidToken: true });
		if (password.length < PASSWORD_MIN_LENGTH) return fail(400, { tooShort: true });
		if (password.length > PASSWORD_MAX_LENGTH) return fail(400, { tooLong: true });
		if (password !== confirm) return fail(400, { mismatch: true });

		try {
			await auth.api.resetPassword({ body: { newPassword: password, token } });
		} catch (error) {
			if (error instanceof APIError && /INVALID_TOKEN/i.test(String(error.body?.code ?? ''))) {
				return fail(400, { invalidToken: true });
			}
			logger.warn(
				{ error: error instanceof Error ? error.message : String(error) },
				'[PasswordReset] Password reset failed'
			);
			return fail(400, { failed: true });
		}

		throw redirect(303, withBase('/login?reset=1'));
	}
};

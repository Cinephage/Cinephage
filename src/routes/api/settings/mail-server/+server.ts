import type { RequestHandler } from './$types';
import { z } from 'zod';
import { createChildLogger } from '#lib/logging/index.js';
import { requireAdmin } from '#lib/server/auth/authorization.js';
import {
	MailServerError,
	deleteMailServer,
	getMailServerPublic,
	resolveMailServerInput,
	saveMailServer
} from '#lib/server/settings/mail-server.js';
import { parseAddress, sendSmtpEmail } from '#lib/server/notifications/providers/smtp.js';
import { getPublicBaseUrl } from '#lib/server/notifications/core/links.js';
import * as m from '#lib/paraglide/messages.js';

const logger = createChildLogger({ module: 'MailServerSettingsApi', logDomain: 'system' });

const serverSchema = z.object({
	host: z.string().max(253),
	port: z.union([z.number(), z.string()]),
	security: z.enum(['starttls', 'tls', 'none']),
	username: z.string().max(512).optional().default(''),
	// Blank keeps the saved password.
	password: z.string().max(1024).optional().default(''),
	from: z.string().max(512),
	allowInvalidCerts: z.boolean().optional().default(false)
});

const testSchema = serverSchema.extend({ testTo: z.string().max(320) });

function invalid(message: string) {
	return Response.json({ success: false, error: message }, { status: 400 });
}

/** The mail server, without its password. */
export const GET: RequestHandler = async (event) => {
	const authError = requireAdmin(event);
	if (authError) return authError;
	return Response.json({ success: true, mailServer: await getMailServerPublic() });
};

/** Set the mail server. */
export const PUT: RequestHandler = async (event) => {
	const authError = requireAdmin(event);
	if (authError) return authError;

	const parsed = serverSchema.safeParse(await event.request.json().catch(() => null));
	if (!parsed.success) return invalid('Invalid mail server settings');

	try {
		const mailServer = await saveMailServer(parsed.data);
		logger.info({ host: mailServer.host, port: mailServer.port }, 'Mail server saved');
		return Response.json({ success: true, mailServer });
	} catch (error) {
		if (error instanceof MailServerError) return invalid(error.message);
		logger.error({ err: error }, 'Failed to save the mail server');
		return Response.json({ success: false, error: 'Failed to save' }, { status: 500 });
	}
};

/** Remove the mail server. */
export const DELETE: RequestHandler = async (event) => {
	const authError = requireAdmin(event);
	if (authError) return authError;
	await deleteMailServer();
	logger.info('Mail server removed');
	return Response.json({ success: true, mailServer: await getMailServerPublic() });
};

/** Sends a test email with the form's values, before they are saved. */
export const POST: RequestHandler = async (event) => {
	const authError = requireAdmin(event);
	if (authError) return authError;

	const parsed = testSchema.safeParse(await event.request.json().catch(() => null));
	if (!parsed.success) return invalid('Invalid mail server settings');
	const { testTo, ...input } = parsed.data;
	if (!parseAddress(testTo)) return invalid('Enter a valid address to send the test to');

	let server;
	try {
		server = await resolveMailServerInput(input);
	} catch (error) {
		if (error instanceof MailServerError) return invalid(error.message);
		throw error;
	}

	const baseUrl = (await getPublicBaseUrl()) ?? event.url.origin;
	const result = await sendSmtpEmail(
		{ ...server },
		testTo,
		{
			event: 'test',
			title: m.settings_system_mailServerTestTitle(),
			body: m.settings_system_mailServerTestBody(),
			color: 0x1fb5e3,
			url: `${baseUrl.replace(/\/+$/, '')}/settings/system/general`,
			imageUrl: null,
			fields: [
				{ name: 'Server', value: `${server.host}:${server.port}` },
				{ name: 'Security', value: server.security.toUpperCase() }
			],
			timestamp: new Date().toISOString()
		},
		{ hideSettingsLink: true }
	);

	if (!result.ok) {
		return Response.json({ success: false, error: result.error ?? 'Send failed' }, { status: 502 });
	}
	return Response.json({ success: true });
};

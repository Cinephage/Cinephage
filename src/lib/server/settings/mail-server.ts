/**
 * The instance's mail server (System -> General), stored as one JSON row in
 * `settings` with its credentials encrypted at rest.
 *
 * It is the default for everything that sends email: password reset emails
 * use it, and an Email (SMTP) notification connection uses it unless that
 * connection fills in a server of its own.
 */

import { eq } from 'drizzle-orm';
import { db } from '#lib/server/db/index.js';
import { settings } from '#lib/server/db/schema.js';
import { parseAddress, type SmtpSecurity } from '#lib/server/notifications/providers/smtp.js';
import { decryptSettingValue, encryptSettingValue } from './secretSettings.js';

export const MAIL_SERVER_SETTINGS_KEY = 'mail_server';

export interface MailServerSettings {
	host: string;
	port: number;
	security: SmtpSecurity;
	username: string;
	password: string;
	from: string;
	allowInvalidCerts: boolean;
}

/** What the settings page sees: everything but the password. */
export interface MailServerPublic extends Omit<MailServerSettings, 'password'> {
	configured: boolean;
	passwordSet: boolean;
}

/** Input from the settings page. A blank password keeps the stored one. */
export type MailServerInput = Partial<Omit<MailServerSettings, 'port'>> & {
	port?: number | string;
};

export class MailServerError extends Error {}

const SECURITY_VALUES: readonly SmtpSecurity[] = ['starttls', 'tls', 'none'];

const DEFAULTS: MailServerSettings = {
	host: '',
	port: 587,
	security: 'starttls',
	username: '',
	password: '',
	from: '',
	allowInvalidCerts: false
};

function normalize(raw: Record<string, unknown>): MailServerSettings {
	const security = SECURITY_VALUES.includes(raw.security as SmtpSecurity)
		? (raw.security as SmtpSecurity)
		: DEFAULTS.security;
	const port = Math.trunc(Number(raw.port));
	return {
		host: typeof raw.host === 'string' ? raw.host.trim() : '',
		port: Number.isFinite(port) && port !== 0 ? port : security === 'tls' ? 465 : 587,
		security,
		username: typeof raw.username === 'string' ? raw.username.trim() : '',
		password: typeof raw.password === 'string' ? raw.password : '',
		from: typeof raw.from === 'string' ? raw.from.trim() : '',
		allowInvalidCerts: raw.allowInvalidCerts === true
	};
}

async function readStored(): Promise<MailServerSettings | null> {
	const row = await db.query.settings.findFirst({
		where: eq(settings.key, MAIL_SERVER_SETTINGS_KEY)
	});
	if (!row) return null;
	try {
		const parsed: unknown = JSON.parse(
			decryptSettingValue(MAIL_SERVER_SETTINGS_KEY, row.value) ?? '{}'
		);
		const value = normalize(
			parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {}
		);
		return value.host ? value : null;
	} catch {
		return null;
	}
}

/** The configured server, password included, or null. Server-side use only. */
export function getMailServer(): Promise<MailServerSettings | null> {
	return readStored();
}

export async function isMailServerConfigured(): Promise<boolean> {
	return (await readStored()) !== null;
}

export async function getMailServerPublic(): Promise<MailServerPublic> {
	const stored = await readStored();
	const { password, ...rest } = stored ?? DEFAULTS;
	return { ...rest, configured: stored !== null, passwordSet: Boolean(password) };
}

/**
 * Merges the input over the stored server (a blank password keeps the stored
 * one) and validates it, without saving. Shared by save and the test button,
 * so a test checks exactly what Save would store.
 */
export async function resolveMailServerInput(input: MailServerInput): Promise<MailServerSettings> {
	const stored = await readStored();
	const merged = normalize({ ...(stored ?? DEFAULTS), ...input });
	if (!input.password && stored?.password) merged.password = stored.password;

	if (!merged.host || /[\s/]/.test(merged.host)) {
		throw new MailServerError('A valid server host is required');
	}
	if (merged.port < 1 || merged.port > 65535) {
		throw new MailServerError('The port must be between 1 and 65535');
	}
	if (!parseAddress(merged.from)) {
		throw new MailServerError('A valid sender address is required');
	}
	return merged;
}

export async function saveMailServer(input: MailServerInput): Promise<MailServerPublic> {
	const value = await resolveMailServerInput(input);
	const stored = encryptSettingValue(MAIL_SERVER_SETTINGS_KEY, JSON.stringify(value));
	await db
		.insert(settings)
		.values({ key: MAIL_SERVER_SETTINGS_KEY, value: stored })
		.onConflictDoUpdate({ target: settings.key, set: { value: stored } });
	return getMailServerPublic();
}

export async function deleteMailServer(): Promise<void> {
	await db.delete(settings).where(eq(settings.key, MAIL_SERVER_SETTINGS_KEY));
}

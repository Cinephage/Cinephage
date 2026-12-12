/**
 * Self-service password reset by email.
 *
 * Emails go through the mail server set in System -> General, and the link
 * points at the instance's configured address (the External URL, or the
 * BETTER_AUTH_URL / ORIGIN the operator set). Without both, the
 * "Forgot password?" link stays hidden: the request's own Host header is never
 * used to build a link, since anyone can forge it.
 *
 * Token issuing, expiry and the reset itself are Better Auth's
 * (`requestPasswordReset` / `resetPassword`); this module only decides who
 * gets an email, builds the link and sends it. The request flow never reveals
 * whether an account exists - not in its answer, nor in how long it takes -
 * and is throttled per client and per account.
 */

import { sql } from 'drizzle-orm';
import { db } from '#lib/server/db/index.js';
import { user } from '#lib/server/db/schema.js';
import { sendSmtpEmail } from '#lib/server/notifications/providers/smtp.js';
import { getPublicBaseUrl } from '#lib/server/notifications/core/links.js';
import { getMailServer } from '#lib/server/settings/mail-server.js';
import { consumeRateLimit } from '#lib/server/rate-limit.js';
import { ensureBaseInUrl } from '#lib/paths.js';
import { createChildLogger } from '#lib/logging/index.js';
import * as m from '#lib/paraglide/messages.js';
import { baseLocale, isLocale } from '#lib/paraglide/runtime.js';

const logger = createChildLogger({ module: 'PasswordReset', logDomain: 'system' });

/** Better Auth's reset-token lifetime, in seconds; the email states it. */
export const RESET_TOKEN_TTL_SECONDS = 60 * 60;

/** Path of the page that consumes the token. */
export const RESET_PAGE_PATH = '/login/reset';

const PLACEHOLDER_EMAIL = /@[^@]+\.users\.local$/i;

const CLIENT_WINDOW_MS = 15 * 60 * 1000;
const CLIENT_MAX_REQUESTS = 5;
const ACCOUNT_COOLDOWN_MS = 2 * 60 * 1000;

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/** The mail server that sends account emails, as SMTP agent config, or null. */
export async function getAccountMailerConfig(): Promise<Record<string, unknown> | null> {
	try {
		const server = await getMailServer();
		return server ? { ...server } : null;
	} catch (error) {
		logger.warn(
			{ error: error instanceof Error ? error.message : String(error) },
			'[PasswordReset] Could not read the mail server'
		);
		return null;
	}
}

/**
 * The address reset links point at: the External URL, else BETTER_AUTH_URL or
 * ORIGIN when the operator set one that is not a loopback address. Never
 * anything taken from the request.
 */
export async function getResetBaseUrl(): Promise<string | null> {
	const external = await getPublicBaseUrl();
	if (external) return external;
	for (const raw of [process.env.BETTER_AUTH_URL, process.env.ORIGIN]) {
		const value = raw?.trim().replace(/\/+$/, '');
		if (!value) continue;
		const parsed = URL.parse(value);
		if (!parsed || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) continue;
		if (LOOPBACK_HOSTS.has(parsed.hostname)) continue;
		return ensureBaseInUrl(value);
	}
	return null;
}

/** Reset needs both a mail server and a configured address for the link. */
export async function isPasswordResetAvailable(): Promise<boolean> {
	const [config, baseUrl] = await Promise.all([getAccountMailerConfig(), getResetBaseUrl()]);
	return config !== null && baseUrl !== null;
}

/** True when the client may ask for another reset email; counts the attempt. */
export function allowResetRequest(clientKey: string, now = Date.now()): boolean {
	return consumeRateLimit(clientKey, CLIENT_WINDOW_MS, CLIENT_MAX_REQUESTS, now);
}

/** One reset email per account per cooldown, so the form cannot flood an inbox. */
export function claimAccountCooldown(accountId: string, now = Date.now()): boolean {
	return consumeRateLimit(`password-reset-account:${accountId}`, ACCOUNT_COOLDOWN_MS, 1, now);
}

export interface ResetCandidate {
	id: string;
	email: string;
	username: string | null;
}

/**
 * The account an identifier (username or email, any case) points at, when it
 * can receive a reset email: it exists, is not banned, and has a real address
 * rather than a placeholder from an external sign-in provider.
 */
export async function findResetCandidate(identifier: string): Promise<ResetCandidate | null> {
	const value = identifier.trim().toLowerCase();
	if (!value || value.length > 320) return null;

	const [row] = await db
		.select({
			id: user.id,
			email: user.email,
			username: user.username,
			banned: user.banned
		})
		.from(user)
		.where(sql`lower(${user.username}) = ${value} OR lower(${user.email}) = ${value}`)
		.limit(1);

	if (!row || row.banned) return null;
	if (!row.email || PLACEHOLDER_EMAIL.test(row.email)) return null;
	return { id: row.id, email: row.email, username: row.username };
}

/** Link to Cinephage's own reset page, under the configured address, carrying the token. */
export function buildResetLink(baseUrl: string, token: string): string | null {
	try {
		const link = new URL(`${baseUrl.replace(/\/+$/, '')}${RESET_PAGE_PATH}`);
		if (link.protocol !== 'http:' && link.protocol !== 'https:') return null;
		link.searchParams.set('token', token);
		return link.toString();
	} catch {
		return null;
	}
}

interface ResetEmailRequest {
	user: { id: string; email: string; name?: string | null } & Record<string, unknown>;
	url: string;
	token: string;
}

/**
 * Better Auth's `sendResetPassword` hook - the one choke point for both the
 * Cinephage form and a direct call to `/api/auth/request-password-reset`.
 * It returns at once and sends in the background, so how long a request
 * takes does not depend on whether an email went out.
 */
export async function sendPasswordResetEmail(data: ResetEmailRequest): Promise<void> {
	void deliverPasswordResetEmail(data);
}

/**
 * Applies every guard, then sends the reset email and logs the outcome.
 * Never throws.
 */
export async function deliverPasswordResetEmail(data: ResetEmailRequest): Promise<void> {
	try {
		if (data.user.banned === true || data.user.banned === 1) return;
		if (!data.user.email || PLACEHOLDER_EMAIL.test(data.user.email)) return;
		const config = await getAccountMailerConfig();
		if (!config) {
			logger.warn('[PasswordReset] Reset requested but no mail server is set');
			return;
		}
		const baseUrl = await getResetBaseUrl();
		const link = baseUrl ? buildResetLink(baseUrl, data.token) : null;
		if (!link) {
			logger.warn('[PasswordReset] No External URL set, so no reset link; email not sent');
			return;
		}
		if (!claimAccountCooldown(data.user.id)) {
			logger.info({ userId: data.user.id }, '[PasswordReset] Cooldown active; email not sent');
			return;
		}

		const rawLanguage = typeof data.user.language === 'string' ? data.user.language : '';
		const locale = isLocale(rawLanguage) ? rawLanguage : baseLocale;
		const username =
			(typeof data.user.username === 'string' && data.user.username) || data.user.name || '';
		const minutes = String(RESET_TOKEN_TTL_SECONDS / 60);

		const result = await sendSmtpEmail(
			config,
			data.user.email,
			{
				event: 'test',
				title: m.passwordReset_email_title({}, { locale }),
				body: m.passwordReset_email_body({ username }, { locale }),
				color: 0x1fb5e3,
				url: link,
				imageUrl: null,
				fields: [],
				timestamp: new Date().toISOString()
			},
			{
				badge: m.passwordReset_email_badge({}, { locale }),
				buttonLabel: m.passwordReset_email_button({}, { locale }),
				note: m.passwordReset_email_note({ minutes }, { locale }),
				lang: locale,
				hideSettingsLink: true
			}
		);

		if (result.ok) {
			logger.info({ userId: data.user.id }, '[PasswordReset] Reset email sent');
		} else {
			logger.warn(
				{ userId: data.user.id, error: result.error },
				'[PasswordReset] Reset email failed'
			);
		}
	} catch (error) {
		logger.warn(
			{ userId: data.user.id, error: error instanceof Error ? error.message : String(error) },
			'[PasswordReset] Reset email failed'
		);
	}
}

/**
 * Self-service password reset by email.
 *
 * Emails go through the mail server set in System -> General. Without one,
 * the "Forgot password?" link stays hidden.
 *
 * Token issuing, expiry and the reset itself are Better Auth's
 * (`requestPasswordReset` / `resetPassword`); this module only decides who
 * gets an email, builds the link and sends it. The request flow never reveals
 * whether an account exists, and is throttled per client and per account.
 */

import { sql } from 'drizzle-orm';
import { db } from '#lib/server/db/index.js';
import { user } from '#lib/server/db/schema.js';
import { sendSmtpEmail } from '#lib/server/notifications/providers/smtp.js';
import { getPublicBaseUrl } from '#lib/server/notifications/core/links.js';
import { getMailServer } from '#lib/server/settings/mail-server.js';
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

const clientHits = new Map<string, { count: number; resetAt: number }>();
const accountLastSent = new Map<string, number>();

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

export async function isPasswordResetAvailable(): Promise<boolean> {
	return (await getAccountMailerConfig()) !== null;
}

/** True when the client may ask for another reset email; counts the attempt. */
export function allowResetRequest(clientKey: string, now = Date.now()): boolean {
	const entry = clientHits.get(clientKey);
	if (!entry || entry.resetAt <= now) {
		clientHits.set(clientKey, { count: 1, resetAt: now + CLIENT_WINDOW_MS });
		return true;
	}
	entry.count += 1;
	return entry.count <= CLIENT_MAX_REQUESTS;
}

/** One reset email per account per cooldown, so the form cannot flood an inbox. */
export function claimAccountCooldown(accountId: string, now = Date.now()): boolean {
	const last = accountLastSent.get(accountId);
	if (last !== undefined && now - last < ACCOUNT_COOLDOWN_MS) return false;
	accountLastSent.set(accountId, now);
	return true;
}

/** Test hook: forget all throttling state. */
export function resetPasswordResetThrottle(): void {
	clientHits.clear();
	accountLastSent.clear();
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

/**
 * Link to Cinephage's own reset page carrying the token. The configured
 * External URL wins, so a forged Host header on the request cannot point the
 * link elsewhere; without one, Better Auth's `callbackURL` (the caller's
 * `redirectTo`, already checked against the trusted origins) is used.
 */
export function buildResetLink(
	betterAuthUrl: string,
	token: string,
	publicBaseUrl: string | null
): string | null {
	try {
		const callback = publicBaseUrl
			? `${publicBaseUrl}${RESET_PAGE_PATH}`
			: new URL(betterAuthUrl).searchParams.get('callbackURL');
		if (!callback) return null;
		const link = new URL(callback);
		if (link.protocol !== 'http:' && link.protocol !== 'https:') return null;
		link.searchParams.set('token', token);
		return link.toString();
	} catch {
		return null;
	}
}

/**
 * Better Auth's `sendResetPassword` hook - the one choke point for both the
 * Cinephage form and a direct call to `/api/auth/request-password-reset`, so
 * every guard lives here. Never throws: a skipped or failed send is logged.
 */
export async function sendPasswordResetEmail(data: {
	user: { id: string; email: string; name?: string | null } & Record<string, unknown>;
	url: string;
	token: string;
}): Promise<void> {
	if (data.user.banned === true || data.user.banned === 1) return;
	if (!data.user.email || PLACEHOLDER_EMAIL.test(data.user.email)) return;
	if (!claimAccountCooldown(data.user.id)) {
		logger.info({ userId: data.user.id }, '[PasswordReset] Cooldown active; email not sent');
		return;
	}
	const config = await getAccountMailerConfig();
	if (!config) {
		logger.warn('[PasswordReset] Reset requested but no mail server is set');
		return;
	}
	const link = buildResetLink(data.url, data.token, await getPublicBaseUrl());
	if (!link) {
		logger.warn('[PasswordReset] Could not build a reset link; email not sent');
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
}

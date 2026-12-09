/**
 * Email templates for the SMTP agent, in Cinephage's look: the daisyUI dark
 * base the app ships with and the cyan / teal of the logo.
 *
 * Email clients ignore stylesheets and most modern CSS, so this is the
 * classic recipe: nested tables, inline styles, `bgcolor` fallbacks, no
 * external fonts, and no images Cinephage hosts itself (a homelab URL is
 * unreachable from Gmail's image proxy). Images come from public URLs only:
 * the logo from the project's GitHub repository, the poster from TMDB.
 */

import type { RenderedNotification } from '../core/agent.js';
import { eventLabel } from '../core/render.js';

const THEME = {
	page: '#15191e',
	card: '#1d232a',
	cardRaised: '#232a33',
	border: '#2c343e',
	text: '#ecf0f5',
	muted: '#a6adbb',
	faint: '#6b7280',
	brand: '#1fb5e3',
	onBrand: '#0b1a22'
} as const;

/** Public copy of `static/logo.png`; the instance's own copy is not reachable from mail clients. */
const LOGO_URL = 'https://raw.githubusercontent.com/Cinephage/Cinephage/main/static/logo.png';

const FONT = "-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,'Helvetica Neue',Arial,sans-serif";

function escapeHtml(value: string): string {
	return value
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;')
		.replace(/"/g, '&quot;')
		.replace(/'/g, '&#39;');
}

function isHttpUrl(value: string | null | undefined): value is string {
	return typeof value === 'string' && /^https?:\/\/[^\s"<>]+$/i.test(value);
}

function hexColor(value: number | undefined, fallback: string): string {
	return typeof value === 'number' && Number.isFinite(value)
		? `#${(value & 0xffffff).toString(16).padStart(6, '0')}`
		: fallback;
}

/** Link to the notification settings on the same instance as the deep link, if any. */
function settingsUrl(link: string | null | undefined): string | null {
	if (!isHttpUrl(link)) return null;
	try {
		return new URL('/settings/integrations/notifications', link).toString();
	} catch {
		return null;
	}
}

/**
 * Overrides for emails that are not event notifications (account emails):
 * their own badge, button wording, a note under the button, and no link to
 * the notification settings.
 */
export interface EmailTemplateOptions {
	badge?: string;
	buttonLabel?: string;
	note?: string;
	lang?: string;
	hideSettingsLink?: boolean;
}

export function renderEmailText(
	message: RenderedNotification,
	options: EmailTemplateOptions = {}
): string {
	const badge = options.badge ?? eventLabel(message.event);
	const parts = [`[${badge}] ${message.title}`, '', message.body];
	if (message.fields.length > 0) {
		parts.push('', ...message.fields.map((field) => `${field.name}: ${field.value}`));
	}
	if (message.url) {
		parts.push('', `${options.buttonLabel ?? 'Open in Cinephage'}: ${message.url}`);
	}
	if (options.note) parts.push('', options.note);
	parts.push('', '-- ', 'Sent by Cinephage');
	return parts.join('\r\n');
}

export function renderEmailHtml(
	message: RenderedNotification,
	options: EmailTemplateOptions = {}
): string {
	const accent = hexColor(message.color, THEME.brand);
	const label = escapeHtml((options.badge ?? eventLabel(message.event)).toUpperCase());
	const buttonLabel = escapeHtml(options.buttonLabel ?? 'Open in Cinephage');
	const lang = escapeHtml(options.lang ?? 'en');
	const title = escapeHtml(message.title);
	const body = escapeHtml(message.body).replace(/\r?\n/g, '<br>');
	const preheader = escapeHtml(message.body.replace(/\s+/g, ' ').slice(0, 140));
	const manage = options.hideSettingsLink ? null : settingsUrl(message.url);

	const poster = isHttpUrl(message.imageUrl)
		? `<td width="112" valign="top" style="padding:0 20px 0 0">
<img src="${escapeHtml(message.imageUrl)}" alt="" width="112" style="display:block;width:112px;max-width:112px;height:auto;border:0;border-radius:8px">
</td>`
		: '';

	const fields =
		message.fields.length > 0
			? `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin-top:20px;border-collapse:separate;background:${THEME.cardRaised};border:1px solid ${THEME.border};border-radius:10px">
${message.fields
	.map(
		(field, index) => `<tr>
<td valign="top" style="padding:10px 14px;${index > 0 ? `border-top:1px solid ${THEME.border};` : ''}font:600 12px/18px ${FONT};color:${THEME.muted};text-transform:uppercase;letter-spacing:.04em;white-space:nowrap">${escapeHtml(field.name)}</td>
<td valign="top" style="padding:10px 14px;${index > 0 ? `border-top:1px solid ${THEME.border};` : ''}font:400 14px/20px ${FONT};color:${THEME.text};word-break:break-word;overflow-wrap:anywhere">${escapeHtml(field.value)}</td>
</tr>`
	)
	.join('\n')}
</table>`
			: '';

	const button = isHttpUrl(message.url)
		? `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin-top:24px">
<tr><td bgcolor="${THEME.brand}" style="border-radius:8px;background:${THEME.brand}">
<a href="${escapeHtml(message.url)}" style="display:inline-block;padding:11px 22px;font:700 14px/20px ${FONT};color:${THEME.onBrand};text-decoration:none;border-radius:8px">${buttonLabel} &rarr;</a>
</td></tr>
</table>`
		: '';

	const note = options.note
		? `<p style="margin:20px 0 0;font:400 13px/20px ${FONT};color:${THEME.faint}">${escapeHtml(options.note).replace(/\r?\n/g, '<br>')}</p>`
		: '';

	const footerLink = manage
		? ` &middot; <a href="${escapeHtml(manage)}" style="color:${THEME.muted};text-decoration:underline">Notification settings</a>`
		: '';

	return `<!DOCTYPE html>
<html lang="${lang}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="dark">
<meta name="supported-color-schemes" content="dark">
<title>${title}</title>
</head>
<body style="margin:0;padding:0;background:${THEME.page}" bgcolor="${THEME.page}">
<div style="display:none;max-height:0;overflow:hidden;opacity:0;color:${THEME.page}">${preheader}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="${THEME.page}" style="background:${THEME.page}">
<tr><td align="center" style="padding:32px 12px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:600px">

<tr><td style="padding:0 4px 16px">
<table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr>
<td width="36" valign="middle" style="width:36px"><img src="${LOGO_URL}" alt="Cinephage" width="36" height="36" style="display:block;width:36px;height:36px;border:0;border-radius:9px"></td>
<td valign="middle" style="padding-left:12px;font:800 20px/28px ${FONT};color:#ffffff;letter-spacing:-.01em">Cinephage</td>
</tr></table>
</td></tr>

<tr><td bgcolor="${THEME.card}" style="background:${THEME.card};border:1px solid ${THEME.border};border-radius:14px;overflow:hidden">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
<tr><td height="4" bgcolor="${accent}" style="height:4px;line-height:4px;font-size:0;background:${accent};border-radius:14px 14px 0 0">&nbsp;</td></tr>
<tr><td style="padding:24px 24px 28px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr>
${poster}
<td valign="top">
<span style="display:inline-block;padding:3px 10px;border-radius:999px;background:${accent};font:700 11px/16px ${FONT};letter-spacing:.06em;color:${THEME.onBrand}">${label}</span>
<h1 style="margin:12px 0 8px;font:700 22px/28px ${FONT};color:${THEME.text}">${title}</h1>
<p style="margin:0;font:400 15px/23px ${FONT};color:${THEME.muted}">${body}</p>
</td>
</tr></table>
${fields}
${button}
${note}
</td></tr>
</table>
</td></tr>

<tr><td align="center" style="padding:20px 8px 0;font:400 12px/18px ${FONT};color:${THEME.faint}">
Sent by your Cinephage instance${footerLink}
</td></tr>

</table>
</td></tr>
</table>
</body>
</html>`;
}

/**
 * SMTP agent - sends each notification as an email.
 *
 * A deliberately small SMTP client on `node:net` / `node:tls` rather than a
 * mail library: one message per delivery, so all it needs is EHLO, STARTTLS
 * or implicit TLS, AUTH PLAIN/LOGIN, and one MAIL/RCPT/DATA transaction.
 * The message is multipart/alternative (plain text + HTML) inside a
 * multipart/related that carries the inline logo, all parts base64, so no
 * body line can ever collide with the DATA terminator.
 */

import { randomUUID } from 'node:crypto';
import net from 'node:net';
import tls from 'node:tls';
import {
	type AgentConfig,
	type AgentResult,
	type NotificationAgent,
	type RenderedNotification,
	numberField,
	stringField
} from '../core/agent.js';
import { EMAIL_LOGO_CID, EMAIL_LOGO_PNG_BASE64 } from './email-logo.js';
import { type EmailTemplateOptions, renderEmailHtml, renderEmailText } from './smtp-template.js';

/** SMTP handshakes are chattier than one HTTP call, so they get a longer budget. */
const SMTP_TIMEOUT_MS = 20_000;

export type SmtpSecurity = 'starttls' | 'tls' | 'none';

interface MailAddress {
	name: string;
	address: string;
}

interface SmtpReply {
	code: number;
	lines: string[];
}

class SmtpError extends Error {
	constructor(
		message: string,
		readonly status?: number
	) {
		super(message);
		this.name = 'SmtpError';
	}
}

/** Bare address from `addr` or `Name <addr>`; null when it is not one address. */
export function parseAddress(value: string): MailAddress | null {
	const trimmed = value.trim();
	if (!trimmed || /[\r\n]/.test(trimmed)) return null;
	const angled = /^(.*?)\s*<([^<>\s]+)>$/.exec(trimmed);
	const name = angled ? angled[1].trim().replace(/^"(.*)"$/, '$1') : '';
	const address = angled ? angled[2] : trimmed;
	if (!/^[^\s@<>,;"]+@[^\s@<>,;"]+$/.test(address)) return null;
	return { name, address };
}

function isPrintableAscii(value: string): boolean {
	return /^[\x20-\x7e]*$/.test(value);
}

/** RFC 2047 encoded-word for a header value that is not plain printable ASCII. */
function encodeHeader(value: string): string {
	if (isPrintableAscii(value)) return value;
	return `=?UTF-8?B?${Buffer.from(value, 'utf8').toString('base64')}?=`;
}

function formatAddress(parsed: MailAddress): string {
	if (!parsed.name) return parsed.address;
	const name = isPrintableAscii(parsed.name)
		? `"${parsed.name.replace(/["\\]/g, '\\$&')}"`
		: encodeHeader(parsed.name);
	return `${name} <${parsed.address}>`;
}

function base64Lines(value: string): string {
	return (
		Buffer.from(value, 'utf8')
			.toString('base64')
			.match(/.{1,76}/g)
			?.join('\r\n') ?? ''
	);
}

/** Builds the full RFC 5322 message (headers + MIME body) with CRLF line endings. */
export function buildMessage(
	from: MailAddress,
	to: MailAddress[],
	message: RenderedNotification,
	options: EmailTemplateOptions = {}
): string {
	const boundary = `cinephage-${randomUUID()}`;
	const related = `cinephage-related-${randomUUID()}`;
	const domain = from.address.split('@')[1] || 'cinephage.local';
	const date = new Date(message.timestamp);
	const headers = [
		`From: ${formatAddress(from)}`,
		`To: ${to.map(formatAddress).join(', ')}`,
		`Subject: ${encodeHeader(message.title.replace(/[\r\n]+/g, ' '))}`,
		`Date: ${(Number.isNaN(date.getTime()) ? new Date() : date).toUTCString()}`,
		`Message-ID: <${randomUUID()}@${domain}>`,
		'MIME-Version: 1.0',
		'Auto-Submitted: auto-generated',
		`X-Cinephage-Event: ${message.event}`,
		`Content-Type: multipart/related; type="multipart/alternative"; boundary="${related}"`
	];
	return [
		...headers,
		'',
		`--${related}`,
		`Content-Type: multipart/alternative; boundary="${boundary}"`,
		'',
		`--${boundary}`,
		'Content-Type: text/plain; charset=UTF-8',
		'Content-Transfer-Encoding: base64',
		'',
		base64Lines(renderEmailText(message, options)),
		`--${boundary}`,
		'Content-Type: text/html; charset=UTF-8',
		'Content-Transfer-Encoding: base64',
		'',
		base64Lines(renderEmailHtml(message, options)),
		`--${boundary}--`,
		`--${related}`,
		'Content-Type: image/png; name="cinephage.png"',
		'Content-Transfer-Encoding: base64',
		`Content-ID: <${EMAIL_LOGO_CID}>`,
		'Content-Disposition: inline; filename="cinephage.png"',
		'',
		EMAIL_LOGO_PNG_BASE64.match(/.{1,76}/g)?.join('\r\n') ?? '',
		`--${related}--`,
		''
	].join('\r\n');
}

/** Reply reader over a socket that can be swapped for its TLS upgrade mid-session. */
class SmtpSession {
	private buffer = '';
	private pendingLines: string[] = [];
	private replies: SmtpReply[] = [];
	private waiter: { resolve: (reply: SmtpReply) => void; reject: (error: Error) => void } | null =
		null;
	private failure: Error | null = null;
	private readonly onData = (chunk: Buffer) => this.consume(chunk.toString('utf8'));
	private readonly onError = (error: Error) => this.fail(error);
	private readonly onClose = () => this.fail(new SmtpError('Connection closed by server'));

	constructor(private socket: net.Socket) {
		this.attach(socket);
	}

	private attach(socket: net.Socket): void {
		this.socket = socket;
		socket.on('data', this.onData);
		socket.on('error', this.onError);
		socket.on('close', this.onClose);
	}

	private detach(): net.Socket {
		this.socket.off('data', this.onData);
		this.socket.off('error', this.onError);
		this.socket.off('close', this.onClose);
		return this.socket;
	}

	private consume(text: string): void {
		this.buffer += text;
		let index: number;
		while ((index = this.buffer.indexOf('\n')) !== -1) {
			const line = this.buffer.slice(0, index).replace(/\r$/, '');
			this.buffer = this.buffer.slice(index + 1);
			const match = /^(\d{3})([ -])(.*)$/.exec(line);
			if (!match) continue;
			this.pendingLines.push(match[3]);
			if (match[2] === ' ') {
				this.push({ code: Number(match[1]), lines: this.pendingLines });
				this.pendingLines = [];
			}
		}
	}

	private push(reply: SmtpReply): void {
		if (this.waiter) {
			const { resolve } = this.waiter;
			this.waiter = null;
			resolve(reply);
		} else {
			this.replies.push(reply);
		}
	}

	private fail(error: Error): void {
		if (this.failure) return;
		this.failure = error;
		if (this.waiter) {
			const { reject } = this.waiter;
			this.waiter = null;
			reject(error);
		}
	}

	private read(): Promise<SmtpReply> {
		const next = this.replies.shift();
		if (next) return Promise.resolve(next);
		if (this.failure) return Promise.reject(this.failure);
		return new Promise((resolve, reject) => (this.waiter = { resolve, reject }));
	}

	async expect(codes: number[], what: string): Promise<SmtpReply> {
		const reply = await this.read();
		if (!codes.includes(reply.code)) {
			throw new SmtpError(`${what} rejected: ${reply.code} ${reply.lines.join(' ')}`, reply.code);
		}
		return reply;
	}

	command(line: string, codes: number[], what = line.split(' ')[0]): Promise<SmtpReply> {
		this.socket.write(`${line}\r\n`);
		return this.expect(codes, what);
	}

	write(data: string): void {
		this.socket.write(data);
	}

	/** Swaps the plain socket for its TLS upgrade after STARTTLS. */
	async upgrade(options: tls.ConnectionOptions): Promise<void> {
		const plain = this.detach();
		const secure = await new Promise<tls.TLSSocket>((resolve, reject) => {
			const socket = tls.connect({ ...options, socket: plain }, () => resolve(socket));
			socket.once('error', reject);
			plain.once('close', () => reject(new SmtpError('Connection closed during STARTTLS')));
		});
		this.buffer = '';
		this.attach(secure);
	}

	close(): void {
		this.detach().destroy();
	}
}

/**
 * Opens the connection. `onSocket` gets the socket as soon as it exists, before
 * it connects, so a timeout can destroy a connect that never completes.
 */
function connect(
	host: string,
	port: number,
	security: SmtpSecurity,
	tlsOptions: tls.ConnectionOptions,
	onSocket: (socket: net.Socket) => void
): Promise<net.Socket> {
	return new Promise((resolve, reject) => {
		const socket =
			security === 'tls'
				? tls.connect({ ...tlsOptions, host, port }, () => resolve(socket))
				: net.connect({ host, port }, () => resolve(socket));
		onSocket(socket);
		socket.once('error', reject);
		socket.once('close', () => reject(new SmtpError('Connection closed')));
	});
}

async function authenticate(
	session: SmtpSession,
	capabilities: string[],
	username: string,
	password: string
): Promise<void> {
	const authLine = capabilities.find((line) => /^AUTH[ =]/i.test(line)) ?? '';
	const mechanisms = authLine.toUpperCase().split(/[ =]/).slice(1);
	if (mechanisms.includes('PLAIN') || !mechanisms.includes('LOGIN')) {
		const token = Buffer.from(`\0${username}\0${password}`, 'utf8').toString('base64');
		await session.command(`AUTH PLAIN ${token}`, [235], 'Authentication');
		return;
	}
	await session.command('AUTH LOGIN', [334], 'Authentication');
	await session.command(Buffer.from(username, 'utf8').toString('base64'), [334], 'Authentication');
	await session.command(Buffer.from(password, 'utf8').toString('base64'), [235], 'Authentication');
}

function capabilitiesOf(reply: SmtpReply): string[] {
	return reply.lines.slice(1).map((line) => line.trim());
}

/**
 * A connection with no host of its own sends through the mail server set in
 * System -> General, keeping its own recipients and, if set, its own sender.
 * Loaded lazily: the settings module imports this one.
 */
async function withSystemServer(config: AgentConfig): Promise<AgentConfig | null> {
	if (stringField(config, 'host')) return config;
	const { getMailServer } = await import('#lib/server/settings/mail-server.js');
	const server = await getMailServer();
	if (!server) return null;
	return { ...server, to: config.to, from: stringField(config, 'from') || server.from };
}

async function deliver(
	connectionConfig: AgentConfig,
	message: RenderedNotification,
	options: EmailTemplateOptions = {}
): Promise<AgentResult> {
	const config = await withSystemServer(connectionConfig);
	if (!config) {
		return {
			ok: false,
			error: 'No SMTP server: fill one in here or set up the mail server in System > General'
		};
	}
	const host = stringField(config, 'host');

	const from = parseAddress(stringField(config, 'from'));
	if (!from) return { ok: false, error: 'Sender address is missing or invalid' };

	const rawRecipients = stringField(config, 'to')
		.split(/[,;]/)
		.map((entry) => entry.trim())
		.filter(Boolean);
	if (rawRecipients.length === 0)
		return { ok: false, error: 'Recipient address is not configured' };
	const to: MailAddress[] = [];
	for (const entry of rawRecipients) {
		const parsed = parseAddress(entry);
		if (!parsed) return { ok: false, error: `Invalid recipient address: ${entry}` };
		to.push(parsed);
	}

	const rawSecurity = stringField(config, 'security');
	const security: SmtpSecurity =
		rawSecurity === 'tls' || rawSecurity === 'none' ? rawSecurity : 'starttls';
	const port = Math.trunc(numberField(config, 'port', security === 'tls' ? 465 : 587));
	if (port < 1 || port > 65535) return { ok: false, error: `Invalid SMTP port: ${port}` };

	const username = stringField(config, 'username');
	const password = typeof config.password === 'string' ? config.password : '';
	const tlsOptions: tls.ConnectionOptions = {
		servername: net.isIP(host) ? undefined : host,
		rejectUnauthorized: config.allowInvalidCerts !== true
	};

	// The timeout covers the whole exchange, connect included. When it fires it
	// destroys the socket, so nothing is left open, and `run()` stops at its next
	// step rather than going on to send a message already reported as failed.
	let socket: net.Socket | null = null;
	let session: SmtpSession | null = null;
	let timedOut = false;
	let timer: NodeJS.Timeout | undefined;
	const run = async () => {
		const connected = await connect(host, port, security, tlsOptions, (raw) => (socket = raw));
		if (timedOut) return;
		const active = new SmtpSession(connected);
		session = active;
		await active.expect([220], 'Greeting');
		let capabilities = capabilitiesOf(await active.command('EHLO cinephage', [250], 'EHLO'));

		if (security === 'starttls') {
			if (!capabilities.some((line) => /^STARTTLS\b/i.test(line))) {
				throw new SmtpError('Server does not offer STARTTLS');
			}
			await active.command('STARTTLS', [220]);
			await active.upgrade(tlsOptions);
			capabilities = capabilitiesOf(await active.command('EHLO cinephage', [250], 'EHLO'));
		}

		if (username) await authenticate(active, capabilities, username, password);

		await active.command(`MAIL FROM:<${from.address}>`, [250], 'Sender');
		for (const recipient of to) {
			await active.command(`RCPT TO:<${recipient.address}>`, [250, 251], 'Recipient');
		}
		await active.command('DATA', [354]);
		if (timedOut) throw new SmtpError('Timed out');
		// Dot-stuffing (RFC 5321 4.5.2): a body line starting with '.' gets one more.
		const data = buildMessage(from, to, message, options).replace(/^\./gm, '..');
		active.write(`${data}\r\n.\r\n`);
		await active.expect([250], 'Message');
		try {
			await active.command('QUIT', [221]);
		} catch {
			// The message is already accepted; a server that hangs up on QUIT is fine.
		}
	};

	try {
		await Promise.race([
			run(),
			new Promise<never>((_, reject) => {
				timer = setTimeout(() => {
					timedOut = true;
					(socket as net.Socket | null)?.destroy();
					reject(new SmtpError(`Timed out after ${SMTP_TIMEOUT_MS / 1000}s`));
				}, SMTP_TIMEOUT_MS);
			})
		]);
		return { ok: true };
	} catch (error) {
		return {
			ok: false,
			status: error instanceof SmtpError ? error.status : undefined,
			error: error instanceof Error ? error.message : String(error)
		};
	} finally {
		clearTimeout(timer);
		(session as SmtpSession | null)?.close();
		(socket as net.Socket | null)?.destroy();
	}
}

export const smtpAgent: NotificationAgent = {
	id: 'smtp',
	label: 'Email (SMTP)',
	fields: [
		{
			key: 'host',
			labelKey: 'notifications_field_smtpHost',
			type: 'text',
			placeholder: 'smtp.example.com',
			helpKey: 'notifications_help_smtpHost'
		},
		{
			key: 'port',
			showWhenSet: 'host',
			labelKey: 'notifications_field_smtpPort',
			type: 'number',
			default: 587,
			helpKey: 'notifications_help_smtpPort'
		},
		{
			key: 'security',
			showWhenSet: 'host',
			labelKey: 'notifications_field_smtpSecurity',
			type: 'select',
			default: 'starttls',
			helpKey: 'notifications_help_smtpSecurity',
			options: [
				{ value: 'starttls', labelKey: 'notifications_option_smtpStarttls' },
				{ value: 'tls', labelKey: 'notifications_option_smtpTls' },
				{ value: 'none', labelKey: 'notifications_option_smtpNone' }
			]
		},
		{
			key: 'username',
			showWhenSet: 'host',
			labelKey: 'notifications_field_smtpUsername',
			type: 'text',
			helpKey: 'notifications_help_smtpUsername'
		},
		{
			key: 'password',
			showWhenSet: 'host',
			labelKey: 'notifications_field_smtpPassword',
			type: 'password',
			secret: true
		},
		{
			key: 'from',
			labelKey: 'notifications_field_smtpFrom',
			type: 'text',
			placeholder: 'Cinephage <cinephage@example.com>',
			helpKey: 'notifications_help_smtpFrom'
		},
		{
			key: 'to',
			labelKey: 'notifications_field_smtpTo',
			type: 'text',
			required: true,
			placeholder: 'me@example.com',
			helpKey: 'notifications_help_smtpTo'
		},
		{
			key: 'allowInvalidCerts',
			showWhenSet: 'host',
			labelKey: 'notifications_field_smtpAllowInvalidCerts',
			type: 'boolean',
			default: false
		}
	],
	send: (config, message) => deliver(config, message),
	test: (config, message) => deliver(config, message)
};

/**
 * Sends one email outside the notification pipeline (account emails such as
 * password resets) through the given server, to `to`.
 */
export function sendSmtpEmail(
	config: AgentConfig,
	to: string,
	message: RenderedNotification,
	options: EmailTemplateOptions = {}
): Promise<AgentResult> {
	return deliver({ ...config, to }, message, options);
}

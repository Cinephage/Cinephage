export type DebridProvider = 'realdebrid' | 'torbox' | 'debridlink' | 'alldebrid' | 'premiumize';

/**
 * Providers that cannot be asked for an item by info hash. Their
 * findByInfoHash() answers from our own download_queue, so an id it returns
 * may no longer exist at the provider (DebridCapability.findStoredProviderItemId).
 */
export const HASH_LOOKUP_LESS_DEBRID_PROVIDERS: ReadonlySet<DebridProvider> = new Set([
	'alldebrid',
	'premiumize'
]);

export type DebridReadiness = 'awaiting_selection' | 'pending' | 'ready' | 'terminal';
export type SubmissionInput =
	{ kind: 'magnet'; magnet: string } | { kind: 'torrent'; bytes: Uint8Array; filename: string };
export type DebridErrorKind =
	| 'authentication'
	| 'permission'
	| 'throttled'
	| 'transient'
	| 'terminal'
	| 'ambiguous_submission'
	| 'provider_contract'
	| 'configuration'
	| 'network'
	| 'redirect';

export interface DebridCapability {
	storedClientId: string;
	tokenLoader: () => Promise<string | null>;
	/**
	 * AllDebrid and Premiumize only: neither API has a way to look up a
	 * magnet/transfer by info-hash (AllDebrid's magnet/status and
	 * Premiumize's transfer/list both omit any hash field), so
	 * findByInfoHash is backed by Cinephage's own download_queue history
	 * instead of a provider call. Other providers ignore this.
	 */
	findStoredProviderItemId?: (infoHash: string) => Promise<string | null>;
}
export interface CredentialResult {
	valid: true;
	accountId: string;
	accountLabel?: string;
}
export interface SubmissionResult {
	providerItemId: string;
	duplicateHint?: boolean;
}
export interface ProviderFile {
	providerFileId: string;
	path: string;
	name: string;
	sizeBytes: number;
	selected?: boolean;
}
export interface ProviderItem {
	providerItemId: string;
	providerState: string;
	/** The provider's number for the state, where providerState is only its text. */
	providerCode?: number;
	readiness: DebridReadiness;
	progressPercent?: number;
	files: ProviderFile[];
	terminalReason?: string;
	/** Terminal, and the provider's state blames the release. Unset when it does not say. */
	releaseFault?: boolean;
}
export interface EphemeralLink {
	url: string;
	filename?: string;
	sizeBytes?: number;
}
export interface DeleteResult {
	outcome: 'deleted' | 'already_absent';
}
export interface DebridAdapter {
	readonly provider: DebridProvider;
	readonly storedClientId: string;
	testCredentials(): Promise<CredentialResult>;
	findByInfoHash(infoHash: string): Promise<string | null>;
	submit(input: SubmissionInput): Promise<SubmissionResult>;
	inspect(providerItemId: string): Promise<ProviderItem>;
	resolveFreshLink(providerItemId: string, providerFileId: string): Promise<EphemeralLink>;
	delete(providerItemId: string): Promise<DeleteResult>;
	/**
	 * Pre-download file listing for a CACHED torrent (best-effort evidence
	 * probe for audio-language acquisition; audio-language design 2026-09-15
	 * tier 3). Returns null when the torrent is not cached or the provider
	 * cannot answer - absence of evidence, never an error the caller must
	 * handle beyond catching transport failures.
	 */
	checkInstantFiles?(infoHash: string): Promise<ProviderFile[] | null>;
}
export interface RealDebridAdapter extends DebridAdapter {
	readonly provider: 'realdebrid';
	selectFiles(providerItemId: string, providerFileIds: string[]): Promise<void>;
}
export interface DebridErrorInit {
	kind: DebridErrorKind;
	provider: DebridProvider;
	operation: string;
	httpStatus?: number;
	retryable: boolean;
	retryAfterMs?: number;
	redactedMessage: string;
}

export class DebridError extends Error {
	readonly isDebridError = true;
	readonly kind: DebridErrorKind;
	readonly provider: DebridProvider;
	readonly operation: string;
	readonly httpStatus?: number;
	readonly retryable: boolean;
	readonly retryAfterMs?: number;
	readonly redactedMessage: string;

	constructor(options: DebridErrorInit) {
		super(options.redactedMessage);
		this.name = 'DebridError';
		Object.assign(this, options);
		this.kind = options.kind;
		this.provider = options.provider;
		this.operation = options.operation;
		this.retryable = options.retryable;
		this.redactedMessage = options.redactedMessage;
	}
}

export function isDebridError(value: unknown): value is DebridError {
	return Boolean(
		value &&
		typeof value === 'object' &&
		(value as { isDebridError?: boolean }).isDebridError === true
	);
}

const RD_BASE = 'https://api.real-debrid.com/rest/1.0';
const TB_BASE = 'https://api.torbox.app/v1/api';
const DL_BASE = 'https://debrid-link.com/api/v2';
const AD_BASE = 'https://api.alldebrid.com';
const PM_BASE = 'https://www.premiumize.me/api';
const TOKEN = Symbol('tokenLoader');
const SHA1 = /^[a-f0-9]{40}$/i;
const RETRIES = 3;

function failure(
	provider: DebridProvider,
	operation: string,
	kind: DebridErrorKind,
	redactedMessage: string,
	options: Partial<Pick<DebridErrorInit, 'httpStatus' | 'retryable' | 'retryAfterMs'>> = {}
): DebridError {
	return new DebridError({
		provider,
		operation,
		kind,
		redactedMessage,
		retryable: false,
		...options
	});
}

function contract(provider: DebridProvider, operation: string, message: string): never {
	throw failure(provider, operation, 'provider_contract', message);
}

function retryAfter(response: Response): number | undefined {
	const value = response.headers.get('retry-after')?.trim();
	if (!value) return undefined;
	const seconds = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - Date.now();
	return seconds > 0 ? Math.min(15 * 60_000, Math.max(1000, seconds)) : undefined;
}

function classifyStatus(
	provider: DebridProvider,
	operation: string,
	response: Response,
	mutation: boolean
): DebridError {
	const options = { httpStatus: response.status };
	if (response.status === 429) {
		return failure(provider, operation, 'throttled', 'Provider rate limit reached.', {
			...options,
			retryable: !mutation,
			retryAfterMs: retryAfter(response)
		});
	}
	if (response.status === 401)
		return failure(provider, operation, 'authentication', 'Credentials were rejected.', options);
	if (response.status === 403)
		return failure(provider, operation, 'permission', 'Access was denied.', options);
	if (response.status === 408 || response.status === 425 || response.status >= 500) {
		return failure(
			provider,
			operation,
			mutation ? 'ambiguous_submission' : 'transient',
			mutation ? 'Submission may have completed.' : 'Provider is temporarily unavailable.',
			{ ...options, retryable: !mutation }
		);
	}
	return failure(
		provider,
		operation,
		mutation ? 'ambiguous_submission' : 'provider_contract',
		'Provider returned an unexpected response.',
		options
	);
}

interface RequestOptions {
	operation: string;
	url: string | ((token: string) => string);
	method?: string;
	headers?: Record<string, string>;
	body?: BodyInit | Uint8Array;
	mutation?: boolean;
	tokenInQuery?: boolean;
	allow?: number[];
	attempts?: number;
}

abstract class BaseAdapter {
	abstract readonly provider: DebridProvider;
	readonly storedClientId: string;
	protected readonly hashLookup?: (infoHash: string) => Promise<string | null>;
	private [TOKEN]: () => Promise<string | null>;

	constructor(capability: DebridCapability) {
		this.storedClientId = capability.storedClientId;
		this[TOKEN] = capability.tokenLoader;
		this.hashLookup = capability.findStoredProviderItemId;
	}

	protected request(options: RequestOptions): Promise<Response> {
		const operation = this.performRequest(options);
		void operation.catch(() => undefined);
		return operation;
	}

	private async performRequest(options: RequestOptions): Promise<Response> {
		const mutation = options.mutation ?? false;
		const attempts = options.attempts ?? (mutation ? 1 : RETRIES);
		for (let attempt = 1; ; attempt++) {
			const token = await this[TOKEN]();
			if (!token) {
				throw failure(
					this.provider,
					options.operation,
					'configuration',
					'API token is not available.'
				);
			}
			const controller = new AbortController();
			const timeout = setTimeout(() => controller.abort(), 30_000);
			try {
				const response = await fetch(
					typeof options.url === 'function' ? options.url(token) : options.url,
					{
						method: options.method ?? 'GET',
						headers: {
							...options.headers,
							...(options.tokenInQuery ? {} : { authorization: `Bearer ${token}` })
						},
						body: options.body as BodyInit | undefined,
						redirect: 'manual',
						signal: controller.signal
					}
				);
				if (
					response.type === 'opaqueredirect' ||
					(response.status >= 300 && response.status < 400)
				) {
					throw failure(
						this.provider,
						options.operation,
						'redirect',
						'Provider redirected the request.',
						{
							httpStatus: response.status || undefined
						}
					);
				}
				if (
					(response.status < 200 || response.status >= 300) &&
					!options.allow?.includes(response.status)
				) {
					throw classifyStatus(this.provider, options.operation, response, mutation);
				}
				return response;
			} catch (error) {
				const classified = isDebridError(error)
					? error
					: failure(
							this.provider,
							options.operation,
							mutation ? 'ambiguous_submission' : 'network',
							error instanceof Error && error.name === 'AbortError'
								? 'Request took too long.'
								: 'Network request failed.',
							{ retryable: !mutation }
						);
				if (
					!classified.retryable ||
					attempt >= attempts ||
					classified.kind === 'redirect' ||
					(classified.kind === 'throttled' && attempt >= 2)
				) {
					throw classified;
				}
				await new Promise((resolve) =>
					setTimeout(
						resolve,
						classified.retryAfterMs ?? Math.random() * Math.min(30_000, 1000 * 2 ** (attempt - 1))
					)
				);
			} finally {
				clearTimeout(timeout);
			}
		}
	}

	protected async json(response: Response, operation: string): Promise<unknown> {
		try {
			return await response.json();
		} catch {
			return contract(this.provider, operation, 'Provider response was not valid JSON.');
		}
	}
}

function record(
	value: unknown,
	provider: DebridProvider,
	operation: string
): Record<string, unknown> {
	if (!value || typeof value !== 'object' || Array.isArray(value)) {
		return contract(provider, operation, 'Provider response was malformed.');
	}
	return value as Record<string, unknown>;
}

function infoHash(value: string, provider: DebridProvider): string {
	if (!SHA1.test(value)) return contract(provider, 'findByInfoHash', 'Info hash is invalid.');
	return value.toLowerCase();
}

function files(
	provider: DebridProvider,
	operation: string,
	values: Array<{ id: unknown; path: unknown; size: unknown; selected?: boolean }>
): ProviderFile[] {
	const seen = new Set<string>();
	return values.map((value) => {
		const id = String(value.id);
		if (
			(typeof value.id !== 'string' && typeof value.id !== 'number') ||
			(typeof value.id === 'number' && (!Number.isSafeInteger(value.id) || value.id < 0)) ||
			!id ||
			seen.has(id) ||
			typeof value.path !== 'string' ||
			value.path.includes('\0') ||
			typeof value.size !== 'number' ||
			!Number.isInteger(value.size) ||
			value.size < 0
		) {
			return contract(provider, operation, 'Provider file metadata is invalid.');
		}
		seen.add(id);
		const path = value.path.normalize('NFC').replace(/^\//, '');
		const name = path.split('/').filter(Boolean).at(-1)?.normalize('NFC');
		if (!name) return contract(provider, operation, 'Provider file name is invalid.');
		return {
			providerFileId: id,
			path,
			name,
			sizeBytes: value.size,
			...(value.selected === undefined ? {} : { selected: value.selected })
		};
	});
}

const RD_PENDING = new Set([
	'magnet_conversion',
	'queued',
	'downloading',
	'compressing',
	'uploading'
]);
const RD_TERMINAL = new Set(['magnet_error', 'error', 'virus', 'dead']);
/** The magnet is invalid, the files are infected, nobody seeds. 'error' does not say what went wrong. */
const RD_RELEASE_FAULT = new Set(['magnet_error', 'virus', 'dead']);
const RD_STATES = new Set(['waiting_files_selection', 'downloaded', ...RD_PENDING, ...RD_TERMINAL]);

interface RdInfo {
	id: string;
	status: string;
	progress?: number;
	links: unknown[];
	files: Array<{ id: unknown; path: unknown; bytes: unknown; selected: number }>;
}

class RealDebrid extends BaseAdapter implements RealDebridAdapter {
	readonly provider = 'realdebrid' as const;
	private readonly selected = new Set<string>();

	async testCredentials(): Promise<CredentialResult> {
		const response = await this.request({ operation: 'testCredentials', url: `${RD_BASE}/user` });
		if (response.status !== 200)
			return contract(this.provider, 'testCredentials', 'Unexpected status.');
		const body = record(
			await this.json(response, 'testCredentials'),
			this.provider,
			'testCredentials'
		);
		if (!Number.isInteger(body.id) || typeof body.username !== 'string' || !body.username.trim()) {
			return contract(this.provider, 'testCredentials', 'Account identity is missing.');
		}
		return { valid: true, accountId: String(body.id), accountLabel: body.username };
	}

	async findByInfoHash(hash: string): Promise<string | null> {
		const wanted = infoHash(hash, this.provider);
		const response = await this.request({
			operation: 'findByInfoHash',
			url: `${RD_BASE}/torrents?limit=5000`
		});
		const body = await this.json(response, 'findByInfoHash');
		if (!Array.isArray(body))
			return contract(this.provider, 'findByInfoHash', 'Torrent list is invalid.');
		for (const raw of body) {
			const item = record(raw, this.provider, 'findByInfoHash');
			if (
				typeof item.id !== 'string' ||
				!item.id ||
				typeof item.hash !== 'string' ||
				!SHA1.test(item.hash)
			) {
				return contract(this.provider, 'findByInfoHash', 'Torrent list item is invalid.');
			}
			if (item.hash.toLowerCase() === wanted) return item.id;
		}
		return null;
	}

	/**
	 * Real-Debrid instant availability: per-host variants of file id →
	 * {filename, filesize} for cached torrents. The endpoint has a history of
	 * deprecation churn (rdt-client #545/#617) - 404 and empty bodies are
	 * treated as "no evidence" (null), never an error.
	 */
	async checkInstantFiles(hash: string): Promise<ProviderFile[] | null> {
		const wanted = infoHash(hash, this.provider);
		const response = await this.request({
			operation: 'checkInstantFiles',
			url: `${RD_BASE}/torrents/instantavailability/${wanted}`,
			allow: [404]
		});
		if (response.status === 404) return null;
		const body = record(
			await this.json(response, 'checkInstantFiles'),
			this.provider,
			'checkInstantFiles'
		);
		// Response is keyed by the hash (historically upper-case); match
		// case-insensitively and tolerate a bare variant object.
		const entry = Object.keys(body).find((key) => key.toLowerCase() === wanted) ?? null;
		const variants = entry ? body[entry] : null;
		const rdVariants = (variants as { rd?: unknown }).rd;
		if (!Array.isArray(rdVariants)) {
			return null;
		}
		// Variants are alternative file sets; the most complete one is the
		// best evidence (others are partial cached subsets).
		let best: Array<[string, { filename?: unknown; filesize?: unknown }]> = [];
		for (const rawVariant of rdVariants) {
			const variant = record(rawVariant, this.provider, 'checkInstantFiles');
			const entries = Object.entries(variant) as Array<
				[string, { filename?: unknown; filesize?: unknown }]
			>;
			if (entries.length > best.length) best = entries;
		}
		if (best.length === 0) return null;
		const files: ProviderFile[] = [];
		for (const [id, meta] of best) {
			if (typeof meta?.filename !== 'string' || !meta.filename) continue;
			const name = meta.filename.split(/[\\/]/).pop() ?? meta.filename;
			files.push({
				providerFileId: id,
				path: meta.filename,
				name,
				sizeBytes: typeof meta.filesize === 'number' ? meta.filesize : 0
			});
		}
		return files.length > 0 ? files : null;
	}

	async submit(input: SubmissionInput): Promise<SubmissionResult> {
		const magnet = input.kind === 'magnet';
		const response = await this.request({
			operation: 'submit',
			url: `${RD_BASE}/torrents/${magnet ? 'addMagnet' : 'addTorrent'}`,
			method: magnet ? 'POST' : 'PUT',
			headers: {
				'content-type': magnet ? 'application/x-www-form-urlencoded' : 'application/x-bittorrent'
			},
			body: magnet ? `magnet=${encodeURIComponent(input.magnet)}` : input.bytes,
			mutation: true,
			allow: [400]
		});
		if (response.status === 400) {
			await this.json(response, 'submit');
			return contract(this.provider, 'submit', 'Provider rejected the submission.');
		}
		if (response.status !== 201) return contract(this.provider, 'submit', 'Unexpected status.');
		const body = record(await this.json(response, 'submit'), this.provider, 'submit');
		if (typeof body.id !== 'string' || !body.id)
			return contract(this.provider, 'submit', 'Item ID is missing.');
		return { providerItemId: body.id };
	}

	async inspect(providerItemId: string): Promise<ProviderItem> {
		let raw = await this.rawInfo(providerItemId, RETRIES);
		if (raw.status === 'waiting_files_selection' && !this.selected.has(providerItemId)) {
			this.normalize(raw, providerItemId);
			this.selected.add(providerItemId);
			await this.selectFiles(providerItemId, []);
			raw = await this.rawInfo(providerItemId, RETRIES);
		}
		return this.normalize(raw, providerItemId);
	}

	async selectFiles(providerItemId: string, _ids: string[]): Promise<void> {
		const response = await this.request({
			operation: 'selectFiles',
			url: `${RD_BASE}/torrents/selectFiles/${encodeURIComponent(providerItemId)}`,
			method: 'POST',
			headers: { 'content-type': 'application/x-www-form-urlencoded' },
			body: 'files=all',
			mutation: true,
			allow: [404]
		});
		if (response.status !== 202 && response.status !== 204) {
			return contract(this.provider, 'selectFiles', 'Selection failed.');
		}
	}

	async resolveFreshLink(providerItemId: string, providerFileId: string): Promise<EphemeralLink> {
		const raw = await this.rawInfo(providerItemId, 1);
		const selected = raw.files.filter((file) => file.selected === 1);
		const index = selected.findIndex((file) => String(file.id) === providerFileId);
		const link = raw.links[index];
		if (index < 0 || typeof link !== 'string' || !link) {
			return contract(this.provider, 'resolveFreshLink', 'Selected file link is missing.');
		}
		const response = await this.request({
			operation: 'resolveFreshLink',
			url: `${RD_BASE}/unrestrict/link`,
			method: 'POST',
			headers: { 'content-type': 'application/x-www-form-urlencoded' },
			body: `link=${encodeURIComponent(link)}`,
			attempts: 1
		});
		const body = record(
			await this.json(response, 'resolveFreshLink'),
			this.provider,
			'resolveFreshLink'
		);
		if (
			typeof body.download !== 'string' ||
			!body.download ||
			typeof body.filename !== 'string' ||
			!body.filename ||
			!Number.isInteger(body.filesize) ||
			(body.filesize as number) < 0
		) {
			return contract(this.provider, 'resolveFreshLink', 'Direct link metadata is invalid.');
		}
		return { url: body.download, filename: body.filename, sizeBytes: body.filesize as number };
	}

	async delete(providerItemId: string): Promise<DeleteResult> {
		const response = await this.request({
			operation: 'delete',
			url: `${RD_BASE}/torrents/delete/${encodeURIComponent(providerItemId)}`,
			method: 'DELETE',
			allow: [404]
		});
		if (response.status === 204) return { outcome: 'deleted' };
		if (response.status === 404) return { outcome: 'already_absent' };
		return contract(this.provider, 'delete', 'Delete failed.');
	}

	private async rawInfo(providerItemId: string, attempts: number): Promise<RdInfo> {
		const response = await this.request({
			operation: 'inspect',
			url: `${RD_BASE}/torrents/info/${encodeURIComponent(providerItemId)}`,
			attempts
		});
		const body = record(await this.json(response, 'inspect'), this.provider, 'inspect');
		if (
			body.id !== providerItemId ||
			typeof body.status !== 'string' ||
			!RD_STATES.has(body.status) ||
			!Array.isArray(body.files) ||
			!body.files.every(
				(file) =>
					file &&
					typeof file === 'object' &&
					((file as { selected?: unknown }).selected === 0 ||
						(file as { selected?: unknown }).selected === 1)
			)
		) {
			return contract(this.provider, 'inspect', 'Torrent metadata is invalid.');
		}
		return { ...(body as unknown as RdInfo), links: Array.isArray(body.links) ? body.links : [] };
	}

	private normalize(raw: RdInfo, providerItemId: string): ProviderItem {
		const normalized = files(
			this.provider,
			'inspect',
			raw.files.map((file) => ({
				id: file.id,
				path: file.path,
				size: file.bytes,
				selected: file.selected === 1
			}))
		);
		let readiness: DebridReadiness;
		if (raw.status === 'waiting_files_selection') readiness = 'awaiting_selection';
		else if (RD_PENDING.has(raw.status)) readiness = 'pending';
		else if (RD_TERMINAL.has(raw.status)) readiness = 'terminal';
		else {
			if (
				!normalized.some((file) => file.selected) ||
				raw.links.length !== normalized.filter((file) => file.selected).length
			) {
				return contract(this.provider, 'inspect', 'Selected files and links do not match.');
			}
			readiness = 'ready';
		}
		return {
			providerItemId,
			providerState: raw.status,
			readiness,
			files: normalized,
			...(typeof raw.progress === 'number' && Number.isFinite(raw.progress)
				? { progressPercent: raw.progress }
				: {}),
			...(RD_RELEASE_FAULT.has(raw.status) ? { releaseFault: true } : {}),
			...(readiness === 'terminal' ? { terminalReason: 'Provider reported a terminal state.' } : {})
		};
	}
}

const TB_PENDING = new Set([
	'downloading',
	'uploading',
	'stalled (no seeds)',
	'paused',
	'completed',
	'cached',
	'metaDL',
	'checkingResumeData'
]);
const TB_TERMINAL_CREATE = new Set([
	'MISSING_REQUIRED_OPTION',
	'BOZO_TORRENT',
	'DOWNLOAD_TOO_LARGE',
	'MONTHLY_LIMIT',
	'ACTIVE_LIMIT'
]);

class TorBox extends BaseAdapter implements DebridAdapter {
	readonly provider = 'torbox' as const;

	async testCredentials(): Promise<CredentialResult> {
		const response = await this.request({
			operation: 'testCredentials',
			url: `${TB_BASE}/user/me`,
			allow: [403]
		});
		const data = record(
			await this.envelope(response, 'testCredentials'),
			this.provider,
			'testCredentials'
		);
		if (!Number.isFinite(data.id) || !Number.isFinite(data.plan)) {
			return contract(this.provider, 'testCredentials', 'Account identity is missing.');
		}
		return { valid: true, accountId: String(data.id) };
	}

	async findByInfoHash(hash: string): Promise<string | null> {
		const wanted = infoHash(hash, this.provider);
		const response = await this.request({
			operation: 'findByInfoHash',
			url: `${TB_BASE}/torrents/mylist?bypass_cache=true`
		});
		const data = await this.envelope(response, 'findByInfoHash');
		if (!Array.isArray(data))
			return contract(this.provider, 'findByInfoHash', 'Torrent list is invalid.');
		for (const raw of data) {
			const item = record(raw, this.provider, 'findByInfoHash');
			if (
				!Number.isSafeInteger(item.id) ||
				(item.id as number) < 0 ||
				typeof item.hash !== 'string' ||
				!SHA1.test(item.hash)
			) {
				return contract(this.provider, 'findByInfoHash', 'Torrent list item is invalid.');
			}
			if (item.hash.toLowerCase() === wanted) return String(item.id);
		}
		return null;
	}

	/**
	 * TorBox cached check with file listings (`checkcached?format=list&
	 * listFiles=true`): returns per-hash cached status plus the file list for
	 * cached torrents. Not cached / not listed → null.
	 */
	async checkInstantFiles(hash: string): Promise<ProviderFile[] | null> {
		const wanted = infoHash(hash, this.provider);
		const response = await this.request({
			operation: 'checkInstantFiles',
			url: `${TB_BASE}/torrents/checkcached?hash=${wanted}&format=list&listFiles=true`,
			allow: [404]
		});
		if (response.status === 404) return null;
		const data = await this.envelope(response, 'checkInstantFiles');
		if (!Array.isArray(data)) return null;
		const entry = data.find((raw) => {
			const candidate = record(raw, this.provider, 'checkInstantFiles');
			return typeof candidate.hash === 'string' && candidate.hash.toLowerCase() === wanted;
		});
		if (!entry) return null;
		const item = record(entry, this.provider, 'checkInstantFiles');
		if (!item.cached) return null;
		const rawFiles = item.files;
		if (!Array.isArray(rawFiles) || rawFiles.length === 0) return null;
		const files: ProviderFile[] = [];
		for (const rawFile of rawFiles) {
			const file = record(rawFile, this.provider, 'checkInstantFiles');
			if (typeof file.name !== 'string' || !file.name) continue;
			files.push({
				providerFileId: String(file.id ?? ''),
				path: typeof file.path === 'string' && file.path ? file.path : file.name,
				name: file.name.split(/[\\/]/).pop() ?? file.name,
				sizeBytes: Number.isFinite(file.size) ? (file.size as number) : 0
			});
		}
		return files.length > 0 ? files : null;
	}

	async submit(input: SubmissionInput): Promise<SubmissionResult> {
		const form = new FormData();
		if (input.kind === 'magnet') form.append('magnet', input.magnet);
		else form.append('file', new Blob([input.bytes as BlobPart]), input.filename);
		const response = await this.request({
			operation: 'submit',
			url: `${TB_BASE}/torrents/createtorrent`,
			method: 'POST',
			body: form,
			mutation: true,
			allow: [400, 403]
		});
		const data = record(await this.envelope(response, 'submit'), this.provider, 'submit');
		if (response.status !== 200) {
			return contract(this.provider, 'submit', 'Submission returned an unexpected status.');
		}
		if (
			typeof data.hash !== 'string' ||
			!data.hash ||
			!Number.isFinite(data.torrent_id) ||
			typeof data.auth_id !== 'string' ||
			!data.auth_id
		) {
			return contract(this.provider, 'submit', 'Submission response is invalid.');
		}
		return { providerItemId: String(data.torrent_id) };
	}

	async inspect(providerItemId: string): Promise<ProviderItem> {
		const response = await this.request({
			operation: 'inspect',
			url: `${TB_BASE}/torrents/mylist?id=${encodeURIComponent(providerItemId)}&bypass_cache=true`
		});
		const data = await this.envelope(response, 'inspect');
		const items = Array.isArray(data) ? data : [data];
		const raw = items.find(
			(item) =>
				item && typeof item === 'object' && (item as { id?: unknown }).id === Number(providerItemId)
		);
		const torrent = record(raw, this.provider, 'inspect');
		if (
			!Number.isFinite(torrent.id) ||
			typeof torrent.download_state !== 'string' ||
			typeof torrent.download_finished !== 'boolean' ||
			typeof torrent.download_present !== 'boolean' ||
			!Array.isArray(torrent.files)
		) {
			return contract(this.provider, 'inspect', 'Torrent metadata is invalid.');
		}
		const normalized = files(
			this.provider,
			'inspect',
			torrent.files.map((rawFile) => {
				const file = record(rawFile, this.provider, 'inspect');
				return { id: file.id, path: file.name, size: file.size };
			})
		);
		const state = torrent.download_state;
		const ready =
			torrent.download_finished === true &&
			torrent.download_present === true &&
			normalized.length > 0;
		if (!TB_PENDING.has(state)) return contract(this.provider, 'inspect', 'Unknown torrent state.');
		const progress = torrent.progress;
		return {
			providerItemId: String(torrent.id),
			providerState: state,
			readiness: ready ? 'ready' : 'pending',
			files: normalized,
			...(typeof progress === 'number' && Number.isFinite(progress)
				? { progressPercent: progress <= 1 ? progress * 100 : progress }
				: {})
		};
	}

	async resolveFreshLink(providerItemId: string, providerFileId: string): Promise<EphemeralLink> {
		const response = await this.request({
			operation: 'resolveFreshLink',
			url: (token) =>
				`${TB_BASE}/torrents/requestdl?token=${encodeURIComponent(token)}` +
				`&torrent_id=${encodeURIComponent(providerItemId)}` +
				`&file_id=${encodeURIComponent(providerFileId)}&zip_link=false`,
			tokenInQuery: true,
			attempts: 1,
			allow: [403]
		});
		const data = await this.envelope(response, 'resolveFreshLink');
		if (typeof data !== 'string' || !data)
			return contract(this.provider, 'resolveFreshLink', 'Direct link is missing.');
		return { url: data };
	}

	async delete(providerItemId: string): Promise<DeleteResult> {
		const id = Number(providerItemId);
		if (!Number.isInteger(id) || id < 0)
			return contract(this.provider, 'delete', 'Item ID is invalid.');
		const response = await this.request({
			operation: 'delete',
			url: `${TB_BASE}/torrents/controltorrent`,
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ operation: 'delete', torrent_id: id }),
			allow: [404, 409]
		});
		try {
			const data = await this.envelope(response, 'delete');
			if (response.status !== 200 || data !== null) {
				return contract(this.provider, 'delete', 'Delete response is invalid.');
			}
			return { outcome: 'deleted' };
		} catch (error) {
			if (response.status === 404 && isDebridError(error) && error.kind === 'provider_contract') {
				return { outcome: 'already_absent' };
			}
			throw error;
		}
	}

	private async envelope(response: Response, operation: string): Promise<unknown> {
		const envelope = record(await this.json(response, operation), this.provider, operation);
		if (envelope.success === true && envelope.error === null) return envelope.data;
		const code = typeof envelope.error === 'string' ? envelope.error : '';
		if ((response.status === 401 || response.status === 403) && code === 'BAD_TOKEN') {
			throw failure(this.provider, operation, 'authentication', 'Credentials were rejected.', {
				httpStatus: response.status
			});
		}
		if (operation === 'submit' && TB_TERMINAL_CREATE.has(code)) {
			throw failure(this.provider, operation, 'terminal', 'Provider rejected the submission.', {
				httpStatus: response.status
			});
		}
		if (operation === 'delete' && response.status === 409 && code === 'NOT_OWNER') {
			throw failure(
				this.provider,
				operation,
				'permission',
				'Provider item is not owned by this account.',
				{
					httpStatus: response.status
				}
			);
		}
		throw failure(this.provider, operation, 'provider_contract', 'Provider reported a failure.', {
			httpStatus: response.status
		});
	}
}

const DL_MAX_LIST_PAGES = 20;
const DL_AUTH_ERRORS = new Set(['badToken']);
const DL_PERMISSION_ERRORS = new Set(['accountLocked', 'serverNotAllowed']);
// Mirrors TorBox's TB_TERMINAL_CREATE: quota/size errors on a submission are
// not worth retrying - they'll fail again with the same inputs.
const DL_TERMINAL_SUBMIT_ERRORS = new Set([
	'maxLink',
	'maxLinkHost',
	'maxData',
	'maxDataHost',
	'maxTorrent',
	'maxTransfer',
	'torrentTooBig',
	'freeServerOverload',
	'notAddTorrent'
]);

interface DlFile {
	id: unknown;
	name: unknown;
	size: unknown;
	downloadUrl: unknown;
}

interface DlTorrent {
	id: string;
	error?: number;
	errorString?: string;
	hashString?: string;
	downloaded?: boolean;
	downloadPercent?: number;
	files: DlFile[];
}

class DebridLink extends BaseAdapter implements DebridAdapter {
	readonly provider = 'debridlink' as const;

	async testCredentials(): Promise<CredentialResult> {
		const response = await this.request({
			operation: 'testCredentials',
			url: `${DL_BASE}/account/infos`
		});
		const data = record(
			await this.envelope(response, 'testCredentials'),
			this.provider,
			'testCredentials'
		);
		if (typeof data.username !== 'string' || !data.username.trim()) {
			return contract(this.provider, 'testCredentials', 'Account identity is missing.');
		}
		return {
			valid: true,
			accountId: data.username,
			...(typeof data.email === 'string' && data.email ? { accountLabel: data.email } : {})
		};
	}

	async findByInfoHash(hash: string): Promise<string | null> {
		const wanted = infoHash(hash, this.provider);
		for (let page = 0; page < DL_MAX_LIST_PAGES; page++) {
			const response = await this.request({
				operation: 'findByInfoHash',
				url: `${DL_BASE}/seedbox/list?perPage=100&page=${page}`
			});
			const data = await this.envelope(response, 'findByInfoHash');
			if (!Array.isArray(data)) {
				return contract(this.provider, 'findByInfoHash', 'Torrent list is invalid.');
			}
			for (const raw of data) {
				const item = record(raw, this.provider, 'findByInfoHash');
				if (
					typeof item.id !== 'string' ||
					!item.id ||
					typeof item.hashString !== 'string' ||
					!SHA1.test(item.hashString)
				) {
					return contract(this.provider, 'findByInfoHash', 'Torrent list item is invalid.');
				}
				if (item.hashString.toLowerCase() === wanted) return item.id;
			}
			if (data.length < 100) return null;
		}
		return null;
	}

	// Debrid-Link's dedicated instant-availability endpoint (seedbox/cached)
	// has been withdrawn upstream, so checkInstantFiles is intentionally left
	// unimplemented here (it's optional on DebridAdapter) rather than calling
	// a dead endpoint.

	async submit(input: SubmissionInput): Promise<SubmissionResult> {
		let body: BodyInit;
		let headers: Record<string, string> | undefined;
		if (input.kind === 'magnet') {
			body = JSON.stringify({ url: input.magnet, async: true });
			headers = { 'content-type': 'application/json' };
		} else {
			const form = new FormData();
			form.append('file', new Blob([input.bytes as BlobPart]), input.filename);
			form.append('async', 'true');
			body = form;
		}
		const response = await this.request({
			operation: 'submit',
			url: `${DL_BASE}/seedbox/add`,
			method: 'POST',
			headers,
			body,
			mutation: true
		});
		const data = record(await this.envelope(response, 'submit'), this.provider, 'submit');
		if (typeof data.id !== 'string' || !data.id) {
			return contract(this.provider, 'submit', 'Item ID is missing.');
		}
		return { providerItemId: data.id };
	}

	async inspect(providerItemId: string): Promise<ProviderItem> {
		const raw = await this.rawTorrent(providerItemId);
		return this.normalize(raw);
	}

	async resolveFreshLink(providerItemId: string, providerFileId: string): Promise<EphemeralLink> {
		const raw = await this.rawTorrent(providerItemId);
		const file = raw.files
			.map((candidate) => record(candidate, this.provider, 'resolveFreshLink'))
			.find((candidate) => String(candidate.id) === providerFileId);
		if (
			!file ||
			typeof file.downloadUrl !== 'string' ||
			!file.downloadUrl ||
			typeof file.name !== 'string' ||
			!file.name ||
			typeof file.size !== 'number'
		) {
			return contract(this.provider, 'resolveFreshLink', 'File download link is missing.');
		}
		return { url: file.downloadUrl, filename: file.name, sizeBytes: file.size };
	}

	async delete(providerItemId: string): Promise<DeleteResult> {
		const response = await this.request({
			operation: 'delete',
			url: `${DL_BASE}/seedbox/${encodeURIComponent(providerItemId)}/remove`,
			method: 'DELETE',
			allow: [404]
		});
		if (response.status === 404) return { outcome: 'already_absent' };
		const data = await this.envelope(response, 'delete');
		if (!Array.isArray(data))
			return contract(this.provider, 'delete', 'Delete response is invalid.');
		return data.length === 0 ? { outcome: 'already_absent' } : { outcome: 'deleted' };
	}

	private async rawTorrent(providerItemId: string): Promise<DlTorrent> {
		const response = await this.request({
			operation: 'inspect',
			url: `${DL_BASE}/seedbox/list?ids=${encodeURIComponent(providerItemId)}`
		});
		const data = await this.envelope(response, 'inspect');
		const items = Array.isArray(data) ? data : [];
		const raw = items.find((item) => record(item, this.provider, 'inspect').id === providerItemId);
		const torrent = record(raw, this.provider, 'inspect');
		if (
			typeof torrent.id !== 'string' ||
			torrent.id !== providerItemId ||
			!Array.isArray(torrent.files)
		) {
			return contract(this.provider, 'inspect', 'Torrent metadata is invalid.');
		}
		return torrent as unknown as DlTorrent;
	}

	// No documented status-string enum exists for Debrid-Link torrents (the
	// field is a bare, unlabeled int in every client reviewed). Readiness is
	// derived instead from `downloaded`/`error`, matching how other open-source
	// Debrid-Link clients determine state without relying on that field.
	private normalize(raw: DlTorrent): ProviderItem {
		const normalized = files(
			this.provider,
			'inspect',
			raw.files.map((file) => {
				const f = record(file, this.provider, 'inspect');
				return { id: f.id, path: f.name, size: f.size };
			})
		);
		const hasError = typeof raw.error === 'number' && raw.error !== 0;
		const downloaded = raw.downloaded === true && normalized.length > 0;
		const readiness: DebridReadiness = downloaded ? 'ready' : hasError ? 'terminal' : 'pending';
		const progress = raw.downloadPercent;
		return {
			providerItemId: raw.id,
			providerState:
				typeof raw.errorString === 'string' && raw.errorString
					? raw.errorString
					: downloaded
						? 'downloaded'
						: 'downloading',
			readiness,
			files: normalized,
			...(typeof progress === 'number' && Number.isFinite(progress)
				? { progressPercent: progress }
				: {}),
			...(readiness === 'terminal' ? { terminalReason: 'Provider reported a terminal state.' } : {})
		};
	}

	private async envelope(response: Response, operation: string): Promise<unknown> {
		const envelope = record(await this.json(response, operation), this.provider, operation);
		if (envelope.success === true) return envelope.value;
		const code = typeof envelope.error === 'string' ? envelope.error : '';
		if (DL_AUTH_ERRORS.has(code)) {
			throw failure(this.provider, operation, 'authentication', 'Credentials were rejected.', {
				httpStatus: response.status
			});
		}
		if (DL_PERMISSION_ERRORS.has(code)) {
			throw failure(this.provider, operation, 'permission', 'Access was denied.', {
				httpStatus: response.status
			});
		}
		if (operation === 'submit' && DL_TERMINAL_SUBMIT_ERRORS.has(code)) {
			throw failure(this.provider, operation, 'terminal', 'Provider rejected the submission.', {
				httpStatus: response.status
			});
		}
		throw failure(this.provider, operation, 'provider_contract', 'Provider reported a failure.', {
			httpStatus: response.status
		});
	}
}

const AD_AUTH_ERRORS = new Set(['AUTH_MISSING_APIKEY', 'AUTH_BAD_APIKEY', 'AUTH_USER_BANNED']);
const AD_PERMISSION_ERRORS = new Set([
	'AUTH_BLOCKED',
	'MAGNET_MUST_BE_PREMIUM',
	'MUST_BE_PREMIUM',
	'LINK_HOST_NOT_SUPPORTED'
]);
// Mirrors TorBox's TB_TERMINAL_CREATE: quota/size/format errors on a
// submission won't succeed on retry with the same input.
const AD_TERMINAL_SUBMIT_ERRORS = new Set([
	'MAGNET_INVALID_URI',
	'MAGNET_INVALID_FILE',
	'MAGNET_FILE_UPLOAD_FAILED',
	'MAGNET_NO_URI',
	'MAGNET_TOO_MANY_ACTIVE',
	'MAGNET_TOO_MANY',
	'MAGNET_TOO_LARGE',
	'MAGNET_MAGNET_TOO_BIG',
	'MAGNET_CANT_BOOTSTRAP',
	'MAGNET_UPLOAD_FAILED'
]);

/**
 * The documented status codes that blame the release: not downloaded within 20
 * minutes (7) or 72 hours (10), no peers (15). The other codes from 5 up are
 * trouble at the provider (upload, unpacking, processing, an internal error,
 * the tracker not reached), its size limit (8), or not documented. Files
 * deleted at the hoster (11) does not count either: they had been there, and a
 * new grab of a release takes up the item of an earlier one with the same hash,
 * so the code can be about a copy that had been complete.
 */
const AD_RELEASE_FAULT = new Set([7, 10, 15]);

interface AdFileLeaf {
	id: string;
	path: string;
	size: number;
}

/**
 * AllDebrid's file listing is a nested folder tree ({n: name, e: children}
 * for a folder, {n: name, s: size, l: link} for a file) rather than a flat
 * array like the other providers - flatten it into the same shape `files()`
 * expects, using each leaf's download link as its providerFileId (AllDebrid
 * has no separate numeric file id; the link itself is the stable handle
 * resolveFreshLink later passes straight to link/unlock).
 */
function flattenAdFiles(
	nodes: unknown,
	prefix: string,
	provider: DebridProvider,
	operation: string
): AdFileLeaf[] {
	if (!Array.isArray(nodes)) return [];
	const out: AdFileLeaf[] = [];
	for (const raw of nodes) {
		const node = record(raw, provider, operation);
		if (typeof node.n !== 'string' || !node.n) {
			return contract(provider, operation, 'File tree node is invalid.');
		}
		if (Array.isArray(node.e)) {
			out.push(...flattenAdFiles(node.e, `${prefix}${node.n}/`, provider, operation));
			continue;
		}
		if (typeof node.l !== 'string' || !node.l || typeof node.s !== 'number') {
			return contract(provider, operation, 'File tree leaf is invalid.');
		}
		out.push({ id: node.l, path: `${prefix}${node.n}`, size: node.s });
	}
	return out;
}

class AllDebrid extends BaseAdapter implements DebridAdapter {
	readonly provider = 'alldebrid' as const;

	async testCredentials(): Promise<CredentialResult> {
		const response = await this.request({
			operation: 'testCredentials',
			url: `${AD_BASE}/v4/user`
		});
		const data = record(
			await this.envelope(response, 'testCredentials'),
			this.provider,
			'testCredentials'
		);
		const user = record(data.user, this.provider, 'testCredentials');
		if (typeof user.username !== 'string' || !user.username.trim()) {
			return contract(this.provider, 'testCredentials', 'Account identity is missing.');
		}
		return {
			valid: true,
			accountId: user.username,
			...(typeof user.email === 'string' && user.email ? { accountLabel: user.email } : {})
		};
	}

	// AllDebrid's magnet listing (v4.1/magnet/status) returns no hash field
	// and has no hash filter, so there is no provider-side way to look this
	// up. Backed by the caller-supplied hashLookup instead (see
	// DebridCapability.findStoredProviderItemId) - absent that, every call
	// is "not found", same as a fresh account.
	async findByInfoHash(hash: string): Promise<string | null> {
		const wanted = infoHash(hash, this.provider);
		if (!this.hashLookup) return null;
		return this.hashLookup(wanted);
	}

	async submit(input: SubmissionInput): Promise<SubmissionResult> {
		let body: BodyInit;
		let headers: Record<string, string> | undefined;
		let url: string;
		if (input.kind === 'magnet') {
			url = `${AD_BASE}/v4/magnet/upload`;
			body = `magnets[]=${encodeURIComponent(input.magnet)}`;
			headers = { 'content-type': 'application/x-www-form-urlencoded' };
		} else {
			url = `${AD_BASE}/v4/magnet/upload/file`;
			const form = new FormData();
			form.append('files[]', new Blob([input.bytes as BlobPart]), input.filename);
			body = form;
		}
		const response = await this.request({
			operation: 'submit',
			url,
			method: 'POST',
			headers,
			body,
			mutation: true
		});
		const data = record(await this.envelope(response, 'submit'), this.provider, 'submit');
		const list = input.kind === 'magnet' ? data.magnets : data.files;
		if (!Array.isArray(list) || list.length === 0) {
			return contract(this.provider, 'submit', 'Submission response is invalid.');
		}
		const entry = record(list[0], this.provider, 'submit');
		if (entry.error) {
			const err = record(entry.error, this.provider, 'submit');
			const code = typeof err.code === 'string' ? err.code : '';
			if (AD_TERMINAL_SUBMIT_ERRORS.has(code)) {
				throw failure(this.provider, 'submit', 'terminal', 'Provider rejected the submission.');
			}
			return contract(this.provider, 'submit', 'Provider rejected the submission.');
		}
		if (typeof entry.id !== 'number' && typeof entry.id !== 'string') {
			return contract(this.provider, 'submit', 'Item ID is missing.');
		}
		return { providerItemId: String(entry.id) };
	}

	async inspect(providerItemId: string): Promise<ProviderItem> {
		const response = await this.request({
			operation: 'inspect',
			url: `${AD_BASE}/v4.1/magnet/status`,
			method: 'POST',
			headers: { 'content-type': 'application/x-www-form-urlencoded' },
			body: `id=${encodeURIComponent(providerItemId)}`
		});
		const data = record(await this.envelope(response, 'inspect'), this.provider, 'inspect');
		const list = Array.isArray(data.magnets) ? data.magnets : [];
		const raw = list.find(
			(item) => String(record(item, this.provider, 'inspect').id) === providerItemId
		);
		const magnet = record(raw, this.provider, 'inspect');
		if (typeof magnet.statusCode !== 'number') {
			return contract(this.provider, 'inspect', 'Magnet metadata is invalid.');
		}
		return this.normalize(magnet);
	}

	async resolveFreshLink(_providerItemId: string, providerFileId: string): Promise<EphemeralLink> {
		const response = await this.request({
			operation: 'resolveFreshLink',
			url: `${AD_BASE}/v4/link/unlock`,
			method: 'POST',
			headers: { 'content-type': 'application/x-www-form-urlencoded' },
			body: `link=${encodeURIComponent(providerFileId)}`,
			attempts: 1
		});
		const data = record(
			await this.envelope(response, 'resolveFreshLink'),
			this.provider,
			'resolveFreshLink'
		);
		// A hoster link that needs time to generate (link/delayed polling) is
		// treated as a contract failure here rather than polled inline - rare
		// for torrent magnets (this path's only use), and the caller's normal
		// retry cadence covers it.
		if (typeof data.delayed === 'number' && data.delayed > 0) {
			return contract(this.provider, 'resolveFreshLink', 'Direct link is still being generated.');
		}
		if (
			typeof data.link !== 'string' ||
			!data.link ||
			typeof data.filename !== 'string' ||
			!data.filename ||
			typeof data.filesize !== 'number'
		) {
			return contract(this.provider, 'resolveFreshLink', 'Direct link metadata is invalid.');
		}
		return { url: data.link, filename: data.filename, sizeBytes: data.filesize };
	}

	async delete(providerItemId: string): Promise<DeleteResult> {
		const response = await this.request({
			operation: 'delete',
			url: `${AD_BASE}/v4/magnet/delete`,
			method: 'POST',
			headers: { 'content-type': 'application/x-www-form-urlencoded' },
			body: `id=${encodeURIComponent(providerItemId)}`
		});
		const envelope = record(await this.json(response, 'delete'), this.provider, 'delete');
		if (envelope.status === 'success') return { outcome: 'deleted' };
		const err = record(envelope.error, this.provider, 'delete');
		if (err.code === 'MAGNET_INVALID_ID') return { outcome: 'already_absent' };
		return contract(this.provider, 'delete', 'Delete failed.');
	}

	// No readiness beyond statusCode is documented (no state-machine, no
	// "downloading"/"ready" string enum) - 4 is the only "ready" value; 0-3
	// are in-progress, 5+ are all terminal/error variants.
	private normalize(magnet: Record<string, unknown>): ProviderItem {
		const statusCode = magnet.statusCode as number;
		const flat = flattenAdFiles(magnet.files, '', this.provider, 'inspect');
		const normalized = files(
			this.provider,
			'inspect',
			flat.map((f) => ({ id: f.id, path: f.path, size: f.size }))
		);
		const readiness: DebridReadiness =
			statusCode === 4 ? 'ready' : statusCode >= 5 ? 'terminal' : 'pending';
		return {
			providerItemId: String(magnet.id),
			providerState: typeof magnet.status === 'string' ? magnet.status : String(statusCode),
			providerCode: statusCode,
			readiness,
			files: normalized,
			...(AD_RELEASE_FAULT.has(statusCode) ? { releaseFault: true } : {}),
			...(readiness === 'terminal' ? { terminalReason: 'Provider reported a terminal state.' } : {})
		};
	}

	private async envelope(response: Response, operation: string): Promise<unknown> {
		const envelope = record(await this.json(response, operation), this.provider, operation);
		if (envelope.status === 'success') return envelope.data;
		const err = record(envelope.error, this.provider, operation);
		const code = typeof err.code === 'string' ? err.code : '';
		if (AD_AUTH_ERRORS.has(code)) {
			throw failure(this.provider, operation, 'authentication', 'Credentials were rejected.', {
				httpStatus: response.status
			});
		}
		if (AD_PERMISSION_ERRORS.has(code)) {
			throw failure(this.provider, operation, 'permission', 'Access was denied.', {
				httpStatus: response.status
			});
		}
		if (operation === 'submit' && AD_TERMINAL_SUBMIT_ERRORS.has(code)) {
			throw failure(this.provider, operation, 'terminal', 'Provider rejected the submission.', {
				httpStatus: response.status
			});
		}
		throw failure(this.provider, operation, 'provider_contract', 'Provider reported a failure.', {
			httpStatus: response.status
		});
	}
}

const PM_STATUSES = new Set(['queued', 'running', 'seeding', 'finished', 'error']);
const PM_AUTH_ERRORS = new Set(['authentication_failed']);
const PM_PERMISSION_ERRORS = new Set(['permission_denied']);
const PM_THROTTLED_ERRORS = new Set(['rate_limit_reached', 'service_down']);
// Mirrors TorBox's TB_TERMINAL_CREATE: quota/support errors on a submission
// won't succeed on retry with the same input.
const PM_TERMINAL_SUBMIT_ERRORS = new Set([
	'service_limit_reached',
	'account_limit_reached',
	'service_unsupported',
	'invalid_request',
	'permanent_error'
]);
const PM_TRANSIENT_ERRORS = new Set([
	'transient_error',
	'link_generation_failed',
	'semi_permanent_error',
	'unknown_error'
]);
// Bound on folder-tree recursion depth when flattening a multi-file
// transfer's cloud folder (folder/list only returns one level per call,
// unlike AllDebrid's single-response tree) - generous for any real release,
// a backstop against a pathological/cyclic structure.
const PM_MAX_FOLDER_DEPTH = 10;

class Premiumize extends BaseAdapter implements DebridAdapter {
	readonly provider = 'premiumize' as const;

	async testCredentials(): Promise<CredentialResult> {
		const response = await this.request({
			operation: 'testCredentials',
			url: `${PM_BASE}/account/info`
		});
		const data = record(
			await this.envelope(response, 'testCredentials'),
			this.provider,
			'testCredentials'
		);
		if (typeof data.customer_id !== 'string' || !data.customer_id) {
			return contract(this.provider, 'testCredentials', 'Account identity is missing.');
		}
		return { valid: true, accountId: data.customer_id };
	}

	// Premiumize's transfer/list has no hash field and cache/check takes a
	// link, not a hash - see DebridCapability.findStoredProviderItemId.
	async findByInfoHash(hash: string): Promise<string | null> {
		const wanted = infoHash(hash, this.provider);
		if (!this.hashLookup) return null;
		return this.hashLookup(wanted);
	}

	async submit(input: SubmissionInput): Promise<SubmissionResult> {
		let body: BodyInit;
		let headers: Record<string, string> | undefined;
		if (input.kind === 'magnet') {
			body = `src=${encodeURIComponent(input.magnet)}`;
			headers = { 'content-type': 'application/x-www-form-urlencoded' };
		} else {
			const form = new FormData();
			form.append('src', new Blob([input.bytes as BlobPart]), input.filename);
			body = form;
		}
		const response = await this.request({
			operation: 'submit',
			url: `${PM_BASE}/transfer/create`,
			method: 'POST',
			headers,
			body,
			mutation: true
		});
		const data = record(await this.envelope(response, 'submit'), this.provider, 'submit');
		if (typeof data.id !== 'string' || !data.id) {
			return contract(this.provider, 'submit', 'Item ID is missing.');
		}
		return { providerItemId: data.id };
	}

	async inspect(providerItemId: string): Promise<ProviderItem> {
		const response = await this.request({ operation: 'inspect', url: `${PM_BASE}/transfer/list` });
		const data = record(await this.envelope(response, 'inspect'), this.provider, 'inspect');
		const list = Array.isArray(data.transfers) ? data.transfers : [];
		const raw = list.find((item) => record(item, this.provider, 'inspect').id === providerItemId);
		const transfer = record(raw, this.provider, 'inspect');
		if (typeof transfer.status !== 'string' || !PM_STATUSES.has(transfer.status)) {
			return contract(this.provider, 'inspect', 'Transfer metadata is invalid.');
		}
		return this.normalize(transfer);
	}

	async resolveFreshLink(_providerItemId: string, providerFileId: string): Promise<EphemeralLink> {
		const response = await this.request({
			operation: 'resolveFreshLink',
			url: `${PM_BASE}/item/details?id=${encodeURIComponent(providerFileId)}`,
			attempts: 1
		});
		const data = record(
			await this.envelope(response, 'resolveFreshLink'),
			this.provider,
			'resolveFreshLink'
		);
		if (
			typeof data.link !== 'string' ||
			!data.link ||
			typeof data.name !== 'string' ||
			!data.name ||
			typeof data.size !== 'number'
		) {
			return contract(this.provider, 'resolveFreshLink', 'Direct link metadata is invalid.');
		}
		return { url: data.link, filename: data.name, sizeBytes: data.size };
	}

	async delete(providerItemId: string): Promise<DeleteResult> {
		const response = await this.request({
			operation: 'delete',
			url: `${PM_BASE}/transfer/delete`,
			method: 'POST',
			headers: { 'content-type': 'application/x-www-form-urlencoded' },
			body: `id=${encodeURIComponent(providerItemId)}`
		});
		const envelope = record(await this.json(response, 'delete'), this.provider, 'delete');
		if (envelope.status === 'success') return { outcome: 'deleted' };
		if (envelope.code === 'not_found') return { outcome: 'already_absent' };
		return contract(this.provider, 'delete', 'Delete failed.');
	}

	private async singleFile(fileId: string): Promise<ProviderFile[]> {
		const response = await this.request({
			operation: 'inspect',
			url: `${PM_BASE}/item/details?id=${encodeURIComponent(fileId)}`
		});
		const data = record(await this.envelope(response, 'inspect'), this.provider, 'inspect');
		return files(this.provider, 'inspect', [{ id: data.id, path: data.name, size: data.size }]);
	}

	/**
	 * Premiumize's cloud folder/list returns one level of {id, name, type,
	 * size?} entries per call (no nested tree in a single response, unlike
	 * AllDebrid) - recurse into any subfolder entries to build the same flat
	 * path list the other providers hand back directly.
	 */
	private async listFolderFiles(
		folderId: string,
		prefix: string,
		depth: number
	): Promise<Array<{ id: unknown; path: string; size: unknown }>> {
		if (depth > PM_MAX_FOLDER_DEPTH) return [];
		const response = await this.request({
			operation: 'inspect',
			url: `${PM_BASE}/folder/list?id=${encodeURIComponent(folderId)}`
		});
		const data = record(await this.envelope(response, 'inspect'), this.provider, 'inspect');
		const content = Array.isArray(data.content) ? data.content : [];
		const out: Array<{ id: unknown; path: string; size: unknown }> = [];
		for (const raw of content) {
			const entry = record(raw, this.provider, 'inspect');
			if (typeof entry.name !== 'string' || !entry.name) {
				return contract(this.provider, 'inspect', 'Folder entry is invalid.');
			}
			if (entry.type === 'folder' && typeof entry.id === 'string' && entry.id) {
				out.push(...(await this.listFolderFiles(entry.id, `${prefix}${entry.name}/`, depth + 1)));
			} else if (entry.type === 'file') {
				out.push({ id: entry.id, path: `${prefix}${entry.name}`, size: entry.size });
			}
		}
		return out;
	}

	// No progress/readiness signal beyond the five documented status
	// strings exists - seeding and finished both mean the content is already
	// in the cloud and downloadable, so both map to 'ready'.
	private async normalize(transfer: Record<string, unknown>): Promise<ProviderItem> {
		const status = transfer.status as string;
		const ready = status === 'finished' || status === 'seeding';
		const terminal = status === 'error';
		const readiness: DebridReadiness = ready ? 'ready' : terminal ? 'terminal' : 'pending';
		let normalized: ProviderFile[] = [];
		if (ready) {
			if (typeof transfer.file_id === 'string' && transfer.file_id) {
				normalized = await this.singleFile(transfer.file_id);
			} else if (typeof transfer.folder_id === 'string' && transfer.folder_id) {
				normalized = files(
					this.provider,
					'inspect',
					await this.listFolderFiles(transfer.folder_id, '', 0)
				);
			}
		}
		const progress = transfer.progress;
		return {
			providerItemId: String(transfer.id),
			providerState: status,
			readiness,
			files: normalized,
			...(typeof progress === 'number' && Number.isFinite(progress)
				? { progressPercent: progress * 100 }
				: {}),
			...(terminal ? { terminalReason: 'Provider reported a terminal state.' } : {})
		};
	}

	private async envelope(response: Response, operation: string): Promise<unknown> {
		const envelope = record(await this.json(response, operation), this.provider, operation);
		if (envelope.status === 'success') return envelope;
		const code = typeof envelope.code === 'string' ? envelope.code : '';
		if (PM_AUTH_ERRORS.has(code)) {
			throw failure(this.provider, operation, 'authentication', 'Credentials were rejected.', {
				httpStatus: response.status
			});
		}
		if (PM_PERMISSION_ERRORS.has(code)) {
			throw failure(this.provider, operation, 'permission', 'Access was denied.', {
				httpStatus: response.status
			});
		}
		if (PM_THROTTLED_ERRORS.has(code)) {
			throw failure(this.provider, operation, 'throttled', 'Provider rate limit reached.', {
				httpStatus: response.status,
				retryable: true
			});
		}
		if (operation === 'submit' && PM_TERMINAL_SUBMIT_ERRORS.has(code)) {
			throw failure(this.provider, operation, 'terminal', 'Provider rejected the submission.', {
				httpStatus: response.status
			});
		}
		if (PM_TRANSIENT_ERRORS.has(code)) {
			throw failure(this.provider, operation, 'transient', 'Provider is temporarily unavailable.', {
				httpStatus: response.status,
				retryable: true
			});
		}
		throw failure(this.provider, operation, 'provider_contract', 'Provider reported a failure.', {
			httpStatus: response.status
		});
	}
}

export function createDebridAdapter(
	implementation: DebridProvider,
	capability: DebridCapability
): DebridAdapter {
	if (!capability || typeof capability.tokenLoader !== 'function') {
		throw new Error('createDebridAdapter: capability.tokenLoader is required');
	}
	if (implementation === 'realdebrid') return new RealDebrid(capability);
	if (implementation === 'torbox') return new TorBox(capability);
	if (implementation === 'debridlink') return new DebridLink(capability);
	if (implementation === 'alldebrid') return new AllDebrid(capability);
	if (implementation === 'premiumize') return new Premiumize(capability);
	throw new Error(`createDebridAdapter: unsupported implementation "${implementation}"`);
}

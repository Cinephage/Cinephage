/**
 * The slskd wire protocol, in one place.
 *
 * Both halves of the integration speak it: the download client (request a
 * batch, follow it, cancel it) and the music search (ask the network, read the
 * peers' answers). Search is deliberately *not* part of `IDownloadClient` - a
 * download client follows work, it does not find it - so the protocol lives
 * here and both import it instead of each owning a copy of the same API.
 *
 * Verified against slskd 0.26.2 over the live API, not from documentation:
 * auth is `X-API-Key`, a transfer batch has a stable id that survives listing,
 * and a batch reports its own destination, so a completed download can be
 * located without guessing.
 */

export interface SlskdConnection {
	host: string;
	port: number;
	useSsl: boolean;
	urlBase?: string | null;
	apiKey?: string | null;
	timeoutMs?: number;
}

/** One file offered by a peer in a search response. */
export interface SlskdSearchFile {
	/** The peer's own path; this exact string is what a download requests. */
	filename: string;
	size: number;
	/** Stated bitrate in kbps, when the peer reports one. */
	bitRate?: number | null;
	/** Duration in seconds, when the peer reports one. */
	length?: number | null;
	extension?: string | null;
	isLocked?: boolean | null;
}

/** What one peer answered to a search. */
export interface SlskdSearchResponse {
	username: string;
	hasFreeUploadSlot: boolean;
	queueLength: number;
	/** Bytes per second the peer advertises. */
	uploadSpeed: number;
	files: SlskdSearchFile[];
}

export interface SlskdSearch {
	id: string;
	searchText: string;
	state: string;
	isComplete: boolean;
	responseCount: number;
	fileCount: number;
	startedAt?: string | null;
	endedAt?: string | null;
}

export interface SlskdTransfer {
	id: string;
	batchId: string;
	username: string;
	/** "Download" or "Upload"; the listing includes uploads too. */
	direction?: string;
	filename: string;
	size: number;
	/** slskd's own words, e.g. "Completed, Succeeded" or "Queued, Remotely". */
	state: string;
	bytesTransferred: number;
	percentComplete: number;
	averageSpeed?: number;
	requestedAt?: string | null;
	/** When the peer put it in their upload queue - the stall clock starts here. */
	enqueuedAt?: string | null;
	startedAt?: string | null;
	endedAt?: string | null;
	exception?: string | null;
}

export interface SlskdBatch {
	id: string;
	searchId?: string | null;
	username: string;
	createdAt?: string | null;
	transfers: SlskdTransfer[];
	options?: {
		destination?: string | null;
		externalId?: string | null;
	};
}

export interface SlskdApplication {
	version?: { current?: string; full?: string };
	server?: {
		state?: string;
		isConnected?: boolean;
		isLoggedIn?: boolean;
	};
}

export interface SlskdBatchRequest {
	username: string;
	files: Array<{ filename: string; size: number }>;
	/** Relative to slskd's downloads directory; slskd creates it. */
	destination?: string;
}

export class SlskdApiError extends Error {
	constructor(
		message: string,
		readonly status?: number
	) {
		super(message);
		this.name = 'SlskdApiError';
	}
}

const DEFAULT_TIMEOUT_MS = 30_000;

export class SlskdApi {
	private readonly timeoutMs: number;

	constructor(private readonly connection: SlskdConnection) {
		this.timeoutMs = connection.timeoutMs ?? DEFAULT_TIMEOUT_MS;
	}

	get baseUrl(): string {
		const protocol = this.connection.useSsl ? 'https' : 'http';
		let host = this.connection.host.replace(/^https?:\/\//, '').replace(/\/+$/, '');
		if (host.includes('@')) host = host.split('@').pop() ?? host;
		const base = `${protocol}://${host}:${this.connection.port}`;
		const urlBase = this.connection.urlBase?.trim().replace(/^\/+|\/+$/g, '');
		return urlBase ? `${base}/${urlBase}/api/v0` : `${base}/api/v0`;
	}

	private headers(): Record<string, string> {
		const headers: Record<string, string> = { Accept: 'application/json' };
		if (this.connection.apiKey) headers['X-API-Key'] = this.connection.apiKey;
		return headers;
	}

	private async request<T>(path: string, init: RequestInit = {}): Promise<T> {
		const url = `${this.baseUrl}${path}`;
		let response: Response;
		try {
			response = await fetch(url, {
				...init,
				headers: { ...this.headers(), ...(init.headers ?? {}) },
				signal: AbortSignal.timeout(this.timeoutMs)
			});
		} catch (error) {
			const reason = error instanceof Error ? error.message : String(error);
			throw new SlskdApiError(`Could not reach slskd at ${url}: ${reason}`);
		}

		if (!response.ok) {
			// slskd answers a failed request with a JSON string body or nothing at all.
			const body = await response.text().catch(() => '');
			const detail = body.trim().slice(0, 300);
			throw new SlskdApiError(
				`slskd ${init.method ?? 'GET'} ${path} failed: HTTP ${response.status}${
					detail ? ` - ${detail}` : ''
				}`,
				response.status
			);
		}

		if (response.status === 204) return undefined as T;
		const text = await response.text();
		if (!text.trim()) return undefined as T;
		return JSON.parse(text) as T;
	}

	/** Application state: this is the only endpoint that says "logged in". */
	getApplication(): Promise<SlskdApplication> {
		return this.request<SlskdApplication>('/application');
	}

	/**
	 * Start a search. slskd bounds it itself (`searchTimeout`, `responseLimit`),
	 * so the caller's job is to wait for `isComplete`, not to paginate.
	 */
	startSearch(
		searchText: string,
		options: { searchTimeout?: number; responseLimit?: number; fileLimit?: number } = {}
	): Promise<SlskdSearch> {
		return this.request<SlskdSearch>('/searches', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ searchText, ...options })
		});
	}

	getSearch(id: string): Promise<SlskdSearch> {
		return this.request<SlskdSearch>(`/searches/${encodeURIComponent(id)}`);
	}

	getSearchResponses(id: string): Promise<SlskdSearchResponse[]> {
		return this.request<SlskdSearchResponse[]>(`/searches/${encodeURIComponent(id)}/responses`);
	}

	/** Delete a finished search, so slskd's search list does not grow forever. */
	async deleteSearch(id: string): Promise<void> {
		await this.request<void>(`/searches/${encodeURIComponent(id)}`, { method: 'DELETE' });
	}

	/**
	 * Request a set of files from one peer as a single batch.
	 *
	 * The batch is the unit the rest of Cinephage can follow: one album, one id,
	 * one queue row. Requesting files one by one would hand back one id per
	 * track and leave nothing to correlate them.
	 */
	async addBatch(request: SlskdBatchRequest): Promise<SlskdBatch> {
		const payload = {
			username: request.username,
			files: request.files,
			options: { destination: request.destination }
		};
		const created = await this.request<{ batch?: SlskdBatch } | SlskdBatch>(
			'/transfers/downloads/batches',
			{
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify(payload)
			}
		);
		const batch = 'batch' in created && created.batch ? created.batch : (created as SlskdBatch);
		if (!batch?.id) {
			throw new SlskdApiError('slskd accepted the batch but returned no batch id');
		}
		return batch;
	}

	getBatch(id: string): Promise<SlskdBatch> {
		return this.request<SlskdBatch>(`/transfers/downloads/batches/${encodeURIComponent(id)}`);
	}

	/**
	 * Every download slskd knows about, peer by peer.
	 *
	 * The listing is grouped by peer and directory and carries no batch object,
	 * which is why the client keys transfers by `batchId` instead.
	 */
	listDownloads(): Promise<
		Array<{
			username: string;
			directories: Array<{ directory: string; files: SlskdTransfer[] }>;
		}>
	> {
		return this.request('/transfers/downloads');
	}

	/** Cancel one transfer. `remove` deletes the partial file as well. */
	async cancelTransfer(username: string, id: string, remove = false): Promise<void> {
		const query = remove ? '?remove=true' : '';
		await this.request<void>(
			`/transfers/downloads/${encodeURIComponent(username)}/${encodeURIComponent(id)}${query}`,
			{ method: 'DELETE' }
		);
	}
}

/** A connection for a stored client row. */
export function connectionFromConfig(config: {
	host: string;
	port: number;
	useSsl: boolean;
	urlBase?: string | null;
	apiKey?: string | null;
}): SlskdConnection {
	return {
		host: config.host,
		port: config.port,
		useSsl: config.useSsl,
		urlBase: config.urlBase,
		apiKey: config.apiKey
	};
}

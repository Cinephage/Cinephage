/**
 * Aria2 JSON-RPC client implementation.
 *
 * API reference:
 * https://aria2.github.io/manual/en/html/aria2c.html#rpc-interface
 */

import type { ConnectionTestResult } from '#lib/types/downloadClient.js';
import type {
	AddDownloadOptions,
	DownloadClientConfig,
	DownloadInfo,
	IDownloadClient
} from '../core/interfaces';
import { getBasicAuthHeader } from '../core/client-utils.js';
import {
	buildMagnetFromInfoHash,
	extractInfoHashFromMagnet,
	parseTorrentFile
} from '../utils/torrentParser';

interface Aria2VersionResult {
	version?: string;
	enabledFeatures?: string[];
}

interface Aria2RpcError {
	code: number;
	message: string;
}

interface Aria2RpcResponse<T> {
	id?: string;
	jsonrpc?: string;
	result?: T;
	error?: Aria2RpcError;
}

interface Aria2File {
	path?: string;
}

interface Aria2BittorrentInfo {
	name?: string;
}

interface Aria2BittorrentMeta {
	info?: Aria2BittorrentInfo;
	mode?: 'single' | 'multi';
}

interface Aria2DownloadStatus {
	gid: string;
	status: string;
	totalLength?: string;
	completedLength?: string;
	downloadSpeed?: string;
	uploadSpeed?: string;
	uploadLength?: string;
	eta?: string;
	dir?: string;
	files?: Aria2File[];
	/** BitTorrent only. A key of the download itself, not of `bittorrent`. */
	infoHash?: string;
	bittorrent?: Aria2BittorrentMeta;
	errorCode?: string;
	/** Downloads started by this one: a magnet's metadata starts the real one. */
	followedBy?: string[];
	errorMessage?: string;
	/** Seeders aria2 is connected to (BitTorrent only) */
	numSeeders?: string;
	/** Peers/servers aria2 is connected to */
	connections?: string;
}

type Aria2Status = DownloadInfo['status'];

const ARIA2_FIELDS = [
	'gid',
	'status',
	'totalLength',
	'completedLength',
	'downloadSpeed',
	'uploadSpeed',
	'uploadLength',
	'eta',
	'dir',
	'files',
	'infoHash',
	'bittorrent',
	'errorCode',
	'followedBy',
	'errorMessage',
	'numSeeders',
	'connections'
];

const LIVE_STATUSES = new Set(['active', 'waiting', 'paused']);
/** aria2's exit status for "this info hash is already being downloaded". */
const ERROR_DUPLICATE_INFO_HASH = '12';
// aria2 stops a download in the background and refuses to drop its result until
// then. It can stay "active" for as long as a tracker leaves the "stopped"
// announce unanswered, so after a few tries the stop is forced. All tries make
// 2 seconds of waiting: the queue's delete route gives a client 3 seconds.
const RESULT_REMOVAL_ATTEMPTS = 5;
const ATTEMPTS_BEFORE_FORCE = 3;
const RESULT_REMOVAL_DELAY_MS = 500;
/**
 * Entries aria2 keeps listing that are no download any more: one that was
 * removed before it finished, the refused second add of a torrent, and a
 * magnet's metadata step once the real download exists.
 */
function isLeftover(item: Aria2DownloadStatus): boolean {
	return (
		item.status === 'removed' ||
		item.errorCode === ERROR_DUPLICATE_INFO_HASH ||
		(!!item.infoHash && item.status === 'complete' && !!item.followedBy?.length)
	);
}

/** Which of several entries of one torrent speaks for it; higher wins. */
function entryRank(item: Aria2DownloadStatus): number {
	if (LIVE_STATUSES.has(item.status)) return item.bittorrent?.info ? 3 : 2;
	return item.status === 'complete' ? 1 : 0;
}

/**
 * One entry per torrent. Cinephage knows a torrent by its info hash, and aria2
 * can list the same hash more than once.
 */
function currentDownloads(items: Aria2DownloadStatus[]): Aria2DownloadStatus[] {
	const byKey = new Map<string, Aria2DownloadStatus>();
	for (const item of items) {
		if (isLeftover(item)) continue;
		const key = item.infoHash?.toLowerCase() || item.gid;
		const other = byKey.get(key);
		if (!other || entryRank(item) >= entryRank(other)) byKey.set(key, item);
	}
	return [...byKey.values()];
}

function toNumber(value: string | number | undefined): number {
	if (typeof value === 'number') return Number.isFinite(value) ? value : 0;
	if (!value) return 0;
	const parsed = Number(value);
	return Number.isFinite(parsed) ? parsed : 0;
}

function toDate(value: number | undefined): Date | undefined {
	if (!value || value <= 0) return undefined;
	return new Date(value * 1000);
}

function fileBaseName(pathValue: string): string {
	if (!pathValue) return '';
	const normalized = pathValue.replace(/\/+$/, '');
	const parts = normalized.split('/');
	return parts[parts.length - 1] || normalized;
}

/**
 * Where a download's content is: the folder of a multi-file torrent, else the
 * first file. The importers read everything under what they are given.
 */
function contentPathOf(item: Aria2DownloadStatus, name: string): string {
	const firstPath = item.files?.[0]?.path;
	// aria2 for Windows gives file paths with "/", also where its directory has "\".
	const windows = !!firstPath && !firstPath.includes('\\') && !!item.dir?.includes('\\');
	// A download directory given with a trailing slash shows as "//" in file paths.
	// On Windows, "//" at the start is a network share.
	const collapse = (path: string) =>
		windows ? path.replace(/\\/g, '/').replace(/(?!^)\/{2,}/g, '/') : path.replace(/\/{2,}/g, '/');
	const dir = (windows ? collapse(item.dir ?? '') : item.dir)?.replace(/\/+$/, '');
	const torrentName = item.bittorrent?.info?.name;
	if (item.bittorrent?.mode === 'multi' && torrentName && firstPath && dir !== undefined) {
		// aria2 for Windows writes these characters of the name as %XX in paths.
		const escaped = torrentName.replace(
			/["*:<>?\\|]/g,
			(char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`
		);
		for (const folderName of [torrentName, escaped]) {
			const folder = collapse(`${dir}/${folderName}`);
			// Only when the files really are there (aria2 can be told to put them elsewhere).
			if (collapse(firstPath).startsWith(`${folder}/`)) return folder;
		}
	}
	return firstPath || (item.dir ? `${dir}/${name}` : name);
}

function mapAria2Status(status: string, progress: number, uploadSpeed: number): Aria2Status {
	switch (status) {
		case 'active':
			if (progress >= 1) {
				// Finished. aria2 keeps a torrent 'active' while it seeds, and
				// also when it is finished and nothing is uploading; only the
				// first is seeding, the second must import instead of looking
				// stalled.
				return uploadSpeed > 0 ? 'seeding' : 'completed';
			}
			return 'downloading';
		case 'waiting':
			return 'queued';
		case 'paused':
			return 'paused';
		case 'error':
			return 'error';
		case 'complete':
			return 'completed';
		default:
			return progress >= 1 ? 'completed' : 'downloading';
	}
}

export class Aria2Client implements IDownloadClient {
	readonly implementation = 'aria2';
	readonly keepsFilesOnRemoval = true;
	readonly hasNoCategories = true;

	private config: DownloadClientConfig;
	private requestId = 1;

	constructor(config: DownloadClientConfig) {
		this.config = config;
	}

	private get rpcUrl(): string {
		const protocol = this.config.useSsl ? 'https' : 'http';
		const base = `${protocol}://${this.config.host}:${this.config.port}`;
		const urlBase = this.config.urlBase?.trim().replace(/^\/+|\/+$/g, '');

		if (!urlBase) {
			return `${base}/jsonrpc`;
		}

		if (/jsonrpc$/i.test(urlBase)) {
			return `${base}/${urlBase}`;
		}

		return `${base}/${urlBase}/jsonrpc`;
	}

	private getAuthHeader(): string | null {
		return getBasicAuthHeader(this.config.username, this.config.password);
	}

	private buildRpcParams(params: unknown[]): unknown[] {
		const token = !this.config.username ? this.config.password?.trim() : undefined;
		if (token) {
			return [`token:${token}`, ...params];
		}
		return params;
	}

	private async rpcRequest<T>(method: string, params: unknown[] = []): Promise<T> {
		const headers = new Headers({
			'Content-Type': 'application/json'
		});

		const authHeader = this.getAuthHeader();
		if (authHeader) {
			headers.set('Authorization', authHeader);
		}

		const payload = {
			jsonrpc: '2.0',
			id: String(this.requestId++),
			method,
			params: this.buildRpcParams(params)
		};

		const response = await fetch(this.rpcUrl, {
			method: 'POST',
			headers,
			body: JSON.stringify(payload)
		});

		if (response.status === 401 || response.status === 403) {
			throw new Error('Aria2 authentication failed: Invalid credentials or RPC secret');
		}

		if (!response.ok) {
			throw new Error(`Aria2 API error: ${response.status} ${response.statusText}`);
		}

		let json: Aria2RpcResponse<T>;
		try {
			json = (await response.json()) as Aria2RpcResponse<T>;
		} catch {
			throw new Error('Aria2 API returned an invalid JSON response');
		}

		if (json.error) {
			throw new Error(`Aria2 RPC error (${json.error.code}): ${json.error.message}`);
		}

		return json.result as T;
	}

	private mapDownload(item: Aria2DownloadStatus): DownloadInfo {
		const isTorrent = !!item.bittorrent;
		// A magnet's first download only fetches metadata: it has no info dict yet.
		const metadataPending = isTorrent ? !item.bittorrent?.info : undefined;
		// Its lengths are those of the metadata, not of anything to import.
		const totalLength = metadataPending ? 0 : toNumber(item.totalLength);
		const completedLength = metadataPending ? 0 : toNumber(item.completedLength);
		const progress = totalLength > 0 ? Math.max(0, Math.min(1, completedLength / totalLength)) : 0;
		const downloadSpeed = toNumber(item.downloadSpeed);
		const uploadSpeed = toNumber(item.uploadSpeed);
		const uploadLength = toNumber(item.uploadLength);
		const etaRaw = toNumber(item.eta);
		const eta = etaRaw >= 0 ? etaRaw : undefined;
		const torrentName = item.bittorrent?.info?.name;
		const firstPath = item.files?.[0]?.path;
		const fallbackName = firstPath ? fileBaseName(firstPath) : item.gid;
		const name = torrentName || fallbackName;
		const savePath = item.dir || '';
		// Empty until the metadata is there, as the monitor expects of a torrent.
		const contentPath = metadataPending ? '' : contentPathOf(item, name);
		const hash = item.infoHash?.toLowerCase() || item.gid;
		let status = mapAria2Status(item.status, progress, uploadSpeed);
		// aria2 has no stalled state: an active torrent still fetching metadata,
		// or receiving nothing, is stalled (qBittorrent's metaDL / stalledDL), so
		// the stalled timeouts and the dead-torrent check apply to it.
		if (
			(isTorrent && status === 'downloading' && progress < 1 && downloadSpeed === 0) ||
			// Never finished, also when aria2 calls the metadata step complete.
			(metadataPending && (status === 'downloading' || status === 'completed'))
		) {
			status = 'stalled';
		}
		const ratio = totalLength > 0 ? uploadLength / totalLength : undefined;

		return {
			id: item.gid,
			name,
			hash,
			progress,
			status,
			size: totalLength,
			downloadSpeed,
			uploadSpeed,
			eta,
			savePath,
			contentPath,
			ratio,
			addedOn: toDate(undefined),
			completedOn: undefined,
			// aria2 keeps finished torrents in 'active' (seeding) until their seed
			// limits are met, then moves them to 'complete'. Only then are they
			// safe to move or remove. The mapped status says "completed" already
			// while a torrent still seeds with nothing to upload at the moment.
			canMoveFiles: item.status === 'complete' && !metadataPending,
			canBeRemoved: item.status === 'complete' && !metadataPending,
			errorMessage: item.errorMessage,
			...(isTorrent
				? {
						downloadedBytes: completedLength,
						connectedSeeds: item.numSeeders !== undefined ? toNumber(item.numSeeders) : undefined,
						connectedPeers: item.connections !== undefined ? toNumber(item.connections) : undefined,
						metadataPending
					}
				: {})
		};
	}

	private async listAllDownloads(): Promise<Aria2DownloadStatus[]> {
		const [active, waiting, stopped] = await Promise.all([
			this.rpcRequest<Aria2DownloadStatus[]>('aria2.tellActive', [ARIA2_FIELDS]),
			this.rpcRequest<Aria2DownloadStatus[]>('aria2.tellWaiting', [0, 1000, ARIA2_FIELDS]),
			this.rpcRequest<Aria2DownloadStatus[]>('aria2.tellStopped', [0, 1000, ARIA2_FIELDS])
		]);

		return [...(active || []), ...(waiting || []), ...(stopped || [])];
	}

	private async extractInfoHash(options: AddDownloadOptions): Promise<string | null> {
		if (options.infoHash?.trim()) {
			return options.infoHash.trim().toLowerCase();
		}

		if (options.magnetUri) {
			return (await extractInfoHashFromMagnet(options.magnetUri)) ?? null;
		}

		if (options.torrentFile) {
			const parsed = await parseTorrentFile(options.torrentFile);
			if (parsed.success && parsed.infoHash) {
				return parsed.infoHash.toLowerCase();
			}
		}

		if (options.downloadUrl) {
			const hashMatch = options.downloadUrl.match(/\/([a-fA-F0-9]{40})(?:[/?.]|$)/i);
			if (hashMatch) {
				return hashMatch[1].toLowerCase();
			}
		}

		return null;
	}

	private async findDownloadByHash(infoHash: string): Promise<DownloadInfo | null> {
		const all = currentDownloads(await this.listAllDownloads());
		const normalized = infoHash.toLowerCase();
		const found = all.find((item) => item.infoHash?.toLowerCase() === normalized);
		return found ? this.mapDownload(found) : null;
	}

	async test(): Promise<ConnectionTestResult> {
		try {
			const [version, globalOptions] = await Promise.all([
				this.rpcRequest<Aria2VersionResult>('aria2.getVersion'),
				this.rpcRequest<Record<string, string>>('aria2.getGlobalOption')
			]);

			return {
				success: true,
				details: {
					version: version?.version,
					apiVersion: 'JSON-RPC 2.0',
					savePath: globalOptions?.dir,
					categories: []
				}
			};
		} catch (error) {
			return {
				success: false,
				error: error instanceof Error ? error.message : String(error)
			};
		}
	}

	async addDownload(options: AddDownloadOptions): Promise<string> {
		const infoHash = await this.extractInfoHash(options);
		if (infoHash) {
			const existing = await this.findDownloadByHash(infoHash);
			// A torrent that ended in an error can be added again.
			if (existing && existing.status !== 'error') {
				const duplicateError = new Error(
					`Torrent already exists in Aria2: ${existing.name} (${existing.status}, ${Math.round(existing.progress * 100)}%)`
				);
				(duplicateError as Error & { existingTorrent: DownloadInfo }).existingTorrent = existing;
				(duplicateError as Error & { isDuplicate: boolean }).isDuplicate = true;
				throw duplicateError;
			}
		}

		const rpcOptions: Record<string, string> = {};
		if (options.savePath) {
			rpcOptions.dir = options.savePath;
		}
		if (options.paused) {
			rpcOptions.pause = 'true';
		}
		if (typeof options.seedRatioLimit === 'number') {
			rpcOptions['seed-ratio'] = String(options.seedRatioLimit);
		}
		if (typeof options.seedTimeLimit === 'number') {
			rpcOptions['seed-time'] = String(Math.max(0, Math.round(options.seedTimeLimit)));
		}

		let gid: string;

		if (options.torrentFile) {
			gid = await this.rpcRequest<string>('aria2.addTorrent', [
				options.torrentFile.toString('base64'),
				[],
				rpcOptions
			]);
		} else {
			let uri = options.magnetUri;
			if (!uri && options.infoHash) {
				uri = buildMagnetFromInfoHash(options.infoHash);
			}
			if (!uri && options.downloadUrl) {
				uri = options.downloadUrl;
			}
			if (!uri) {
				throw new Error('Aria2 requires magnet URI, torrent file, info hash, or download URL');
			}

			gid = await this.rpcRequest<string>('aria2.addUri', [[uri], rpcOptions]);
		}

		return infoHash || gid;
	}

	async getDownloads(category?: string): Promise<DownloadInfo[]> {
		const downloads = currentDownloads(await this.listAllDownloads()).map((item) =>
			this.mapDownload(item)
		);
		if (!category?.trim()) {
			return downloads;
		}

		const needle = category.trim().toLowerCase();
		return downloads.filter((download) => download.category?.toLowerCase() === needle);
	}

	async getDownload(id: string): Promise<DownloadInfo | null> {
		if (/^[a-f0-9]{16}$/i.test(id)) {
			try {
				const status = await this.rpcRequest<Aria2DownloadStatus>('aria2.tellStatus', [
					id,
					ARIA2_FIELDS
				]);
				if (!isLeftover(status)) return this.mapDownload(status);
				return status.infoHash ? await this.findDownloadByHash(status.infoHash) : null;
			} catch {
				return null;
			}
		}

		if (/^[a-f0-9]{40}$/i.test(id)) {
			return this.findDownloadByHash(id);
		}

		const all = await this.getDownloads();
		return all.find((download) => download.id === id || download.hash === id) ?? null;
	}

	/**
	 * Every entry of a download: one torrent can have several, and they all have
	 * to go. Running ones first, one per gid.
	 */
	private async findEntries(id: string): Promise<Aria2DownloadStatus[]> {
		const all = await this.listAllDownloads();
		const hash = (all.find((item) => item.gid === id)?.infoHash ?? id).toLowerCase();
		const entries = new Map<string, Aria2DownloadStatus>();
		for (const item of all) {
			if (item.gid !== id && item.infoHash?.toLowerCase() !== hash) continue;
			// A download that is just stopping can be in two of aria2's lists.
			if (!entries.has(item.gid)) entries.set(item.gid, item);
		}
		return [...entries.values()];
	}

	/** Drops the result of a download that was just told to stop. */
	private async removeStopping(gid: string): Promise<void> {
		for (let attempt = 1; attempt <= RESULT_REMOVAL_ATTEMPTS; attempt++) {
			if (attempt > 1) {
				await new Promise((resolve) => setTimeout(resolve, RESULT_REMOVAL_DELAY_MS));
			}
			try {
				await this.rpcRequest<string>('aria2.removeDownloadResult', [gid]);
				return;
			} catch {
				// Still stopping. Giving up after the last try is no error: aria2 has
				// taken the order, and the download stays listed until it is done.
			}
			if (attempt === ATTEMPTS_BEFORE_FORCE) {
				// Does not wait for trackers. Refused if it has stopped meanwhile.
				await this.rpcRequest<string>('aria2.forceRemove', [gid]).catch(() => {});
			}
		}
	}

	/** Takes the download out of aria2's lists. aria2 never deletes the files. */
	async removeDownload(id: string, _deleteFiles: boolean = false): Promise<void> {
		for (const { gid, status } of await this.findEntries(id)) {
			if (!LIVE_STATUSES.has(status)) {
				await this.rpcRequest<string>('aria2.removeDownloadResult', [gid]);
				continue;
			}
			try {
				await this.rpcRequest<string>('aria2.remove', [gid]);
			} catch {
				await this.rpcRequest<string>('aria2.forceRemove', [gid]);
			}
			await this.removeStopping(gid);
		}
	}

	async pauseDownload(id: string): Promise<void> {
		const target = await this.getDownload(id);
		const gid = target?.id || id;
		await this.rpcRequest<string>('aria2.pause', [gid]);
	}

	async resumeDownload(id: string): Promise<void> {
		const target = await this.getDownload(id);
		const gid = target?.id || id;
		await this.rpcRequest<string>('aria2.unpause', [gid]);
	}

	async getDefaultSavePath(): Promise<string> {
		const options = await this.rpcRequest<Record<string, string>>('aria2.getGlobalOption');
		return options?.dir || '';
	}

	async getCategories(): Promise<string[]> {
		return [];
	}

	async ensureCategory(_name: string, _savePath?: string): Promise<void> {
		// Aria2 has no category concept.
	}

	async setSeedingConfig(
		id: string,
		config: { ratioLimit?: number; seedingTimeLimit?: number }
	): Promise<void> {
		const target = await this.getDownload(id);
		const gid = target?.id || id;
		const options: Record<string, string> = {};

		if (typeof config.ratioLimit === 'number') {
			options['seed-ratio'] = String(config.ratioLimit);
		}

		if (typeof config.seedingTimeLimit === 'number') {
			options['seed-time'] = String(Math.max(0, Math.round(config.seedingTimeLimit)));
		}

		if (Object.keys(options).length === 0) {
			return;
		}

		await this.rpcRequest<string>('aria2.changeOption', [gid, options]);
	}

	async getBasePath(): Promise<string | undefined> {
		const path = await this.getDefaultSavePath();
		return path || undefined;
	}
}

/**
 * slskd as a download client.
 *
 * Soulseek has no torrent and no NZB: a download is "these exact files, from
 * this named peer". That shape does not fit `AddDownloadOptions` (magnet /
 * torrent / NZB / URL + info hash), so this client takes an explicit
 * `soulseek` payload - peer, file list and destination - and refuses anything
 * else rather than pretending a URL is a peer.
 *
 * The unit of work is slskd's *batch*: one request covering every file of an
 * album, with one id that survives listing. That is what makes an slskd
 * download a queue row the existing monitor can follow like any other.
 */

import type {
	AddDownloadOptions,
	ConnectionTestResult,
	DownloadClientConfig,
	DownloadInfo,
	IDownloadClient
} from '#lib/server/downloadClients/core/interfaces.js';
import { createChildLogger } from '#lib/logging/index.js';
import { SlskdApi, SlskdApiError, connectionFromConfig, type SlskdBatch } from './api.js';

const logger = createChildLogger({ module: 'SlskdClient', logDomain: 'imports' });

/**
 * slskd transfer states are compound strings ("Completed, Succeeded",
 * "Queued, Remotely"), so the mapping tests the leading word rather than
 * matching whole strings that a version bump can rename.
 */
export function mapTransferState(batch: SlskdBatch): DownloadInfo['status'] {
	const states = batch.transfers.map((transfer) => transfer.state.toLowerCase());
	if (states.some((state) => state.startsWith('failed') || state.startsWith('errored'))) {
		return 'error';
	}
	if (states.some((state) => state.startsWith('rejected'))) return 'error';
	if (states.every((state) => state.startsWith('completed'))) {
		return batch.transfers.every((transfer) => transfer.state.toLowerCase().includes('succeeded'))
			? 'completed'
			: 'error';
	}
	if (states.some((state) => state.startsWith('inprogress') || state.includes('inprogress'))) {
		return 'downloading';
	}
	// "Queued, Remotely" is a peer's upload queue, which is exactly a stall from
	// our side: nothing moves until that stranger starts sending.
	if (states.some((state) => state.startsWith('queued'))) return 'queued';
	if (states.some((state) => state.startsWith('requested'))) return 'queued';
	return 'queued';
}

/**
 * How long a peer may sit on a batch before it is a stall rather than a slow
 * start. Soulseek queues are not ours to speed up, and a stranger's queue can
 * hold a request for days; past this the row is reported as `stalled` so the
 * monitor's existing stalled policy reaps it instead of waiting forever.
 */
const PEER_QUEUE_PATIENCE_MS = 15 * 60_000;

/**
 * True when every file is still in a peer's queue and nothing has moved in the
 * patience window. Partial movement means the peer is working; a finished batch
 * is not a stall whatever its age.
 */
export function isStalledInPeerQueue(batch: SlskdBatch, now: number = Date.now()): boolean {
	if (batch.transfers.length === 0) return false;
	const allQueued = batch.transfers.every((transfer) =>
		transfer.state.toLowerCase().startsWith('queued')
	);
	if (!allQueued) return false;
	if (batch.transfers.some((transfer) => (transfer.bytesTransferred ?? 0) > 0)) return false;

	const since = batch.transfers
		.map((transfer) => transfer.enqueuedAt ?? transfer.requestedAt ?? null)
		.filter((value): value is string => Boolean(value))
		.map((value) => new Date(value).getTime())
		.filter((value) => Number.isFinite(value));
	if (since.length === 0) return false;

	return now - Math.min(...since) > PEER_QUEUE_PATIENCE_MS;
}

function totalSize(batch: SlskdBatch): number {
	return batch.transfers.reduce((sum, transfer) => sum + (transfer.size ?? 0), 0);
}

function transferred(batch: SlskdBatch): number {
	return batch.transfers.reduce((sum, transfer) => sum + (transfer.bytesTransferred ?? 0), 0);
}

export class SlskdClient implements IDownloadClient {
	readonly implementation = 'slskd';
	private readonly api: SlskdApi;

	constructor(private readonly config: DownloadClientConfig) {
		this.api = new SlskdApi(connectionFromConfig(config));
	}

	/** The wire API, for the music search half of the integration. */
	get searchApi(): SlskdApi {
		return this.api;
	}

	async test(): Promise<ConnectionTestResult> {
		try {
			const application = await this.api.getApplication();
			const version = application.version?.current ?? 'unknown';
			// A running slskd with no Soulseek session can accept requests and
			// never fill them, which is the failure worth naming at config time.
			if (application.server && application.server.isLoggedIn === false) {
				return {
					success: false,
					error: `slskd ${version} is running but not logged in to Soulseek (${
						application.server.state ?? 'unknown state'
					})`
				};
			}
			return { success: true, details: { version } };
		} catch (error) {
			return {
				success: false,
				error: error instanceof Error ? error.message : String(error)
			};
		}
	}

	/**
	 * Request an album from one peer. The batch id is the download id: it is the
	 * only handle that groups the tracks back into one queue row.
	 */
	async addDownload(options: AddDownloadOptions): Promise<string> {
		const soulseek = options.soulseek;
		if (!soulseek) {
			throw new SlskdApiError(
				'slskd can only download from a Soulseek peer: supply the peer and its files'
			);
		}
		if (soulseek.files.length === 0) {
			throw new SlskdApiError('slskd was asked to download an empty file list');
		}

		const batch = await this.api.addBatch({
			username: soulseek.username,
			files: soulseek.files.map((file) => ({ filename: file.filename, size: file.size })),
			destination: soulseek.destination ?? options.category
		});

		logger.info(
			{
				batchId: batch.id,
				peer: soulseek.username,
				files: soulseek.files.length,
				destination: batch.options?.destination
			},
			'[Slskd] batch requested'
		);
		return batch.id;
	}

	async getDownloads(category?: string): Promise<DownloadInfo[]> {
		const listing = await this.api.listDownloads();
		const batchIds = new Set<string>();
		for (const peer of listing) {
			for (const directory of peer.directories ?? []) {
				for (const file of directory.files ?? []) {
					if (file.batchId && file.direction !== 'Upload') batchIds.add(file.batchId);
				}
			}
		}

		const batches = await Promise.all(
			[...batchIds].map((id) =>
				this.api.getBatch(id).catch((error): SlskdBatch | null => {
					logger.debug({ batchId: id, error: String(error) }, '[Slskd] batch lookup failed');
					return null;
				})
			)
		);

		const downloads = batches
			.filter((batch): batch is SlskdBatch => batch !== null && batch.transfers.length > 0)
			// The listing mixes uploads (other people taking from us) with our
			// downloads; only the latter belong to a queue row.
			.filter((batch) => batch.transfers[0].direction !== 'Upload')
			.map((batch) => this.toDownloadInfo(batch));

		if (!category) return downloads;
		// The category is the first path segment of the destination.
		return downloads.filter((download) => download.category === category);
	}

	/** One id-addressed request: the monitor uses this to tell "gone" from "busy". */
	async getDownload(id: string): Promise<DownloadInfo | null> {
		try {
			const batch = await this.api.getBatch(id);
			return this.toDownloadInfo(batch);
		} catch (error) {
			if (error instanceof SlskdApiError && error.status === 404) return null;
			throw error;
		}
	}

	async removeDownload(id: string, deleteFiles = false): Promise<void> {
		const batch = await this.api.getBatch(id).catch(() => null);
		if (!batch) return;
		for (const transfer of batch.transfers) {
			await this.api
				.cancelTransfer(transfer.username, transfer.id, deleteFiles)
				.catch((error) =>
					logger.warn(
						{ batchId: id, transferId: transfer.id, error: String(error) },
						'[Slskd] could not cancel a transfer'
					)
				);
		}
	}

	/**
	 * Re-request a batch that failed.
	 *
	 * slskd has no retry of its own, but the batch records exactly what was
	 * asked for - peer, files and destination - so a retry is the same request
	 * under a new batch id. Without this, the queue's retry action falls back to
	 * re-adding from a magnet or URL, and a Soulseek row has neither.
	 */
	async retryDownload(id: string): Promise<string | undefined> {
		const batch = await this.api.getBatch(id).catch(() => null);
		if (!batch || batch.transfers.length === 0) return undefined;

		const retried = await this.api.addBatch({
			username: batch.username,
			files: batch.transfers.map((transfer) => ({
				filename: transfer.filename,
				size: transfer.size
			})),
			destination: batch.options?.destination ?? undefined
		});

		logger.info(
			{ batchId: id, retriedAs: retried.id, files: retried.transfers.length },
			'[Slskd] batch retried'
		);
		return retried.id;
	}

	/**
	 * Soulseek has no pause. The peer's queue is not ours to freeze, so the
	 * honest answer is that the control does not exist rather than a silent
	 * no-op the UI would report as paused.
	 */
	async pauseDownload(): Promise<void> {
		throw new SlskdApiError('slskd transfers cannot be paused');
	}

	async resumeDownload(): Promise<void> {
		throw new SlskdApiError('slskd transfers cannot be resumed');
	}

	/**
	 * slskd downloads to its own configured directory; the Cinephage side needs
	 * the remote path to map completed files back. There is no read-write-safe
	 * endpoint that reports it (options needs an administrator key), so the
	 * client row carries it, exactly like a mapped network client.
	 */
	async getDefaultSavePath(): Promise<string> {
		if (!this.config.downloadPathRemote) {
			throw new SlskdApiError(
				'slskd needs the remote downloads path on this client to import completed files'
			);
		}
		return this.config.downloadPathRemote;
	}

	async getCategories(): Promise<string[]> {
		return [];
	}

	async ensureCategory(): Promise<void> {
		// slskd creates the destination directory on the first transfer.
	}

	async getBasePath(): Promise<string | undefined> {
		return this.config.downloadPathRemote ?? undefined;
	}

	/**
	 * Where the batch landed, in the client's own coordinate space.
	 *
	 * slskd writes every requested file directly into `<downloads>/<destination>`
	 * with its remote basename, so the destination the batch reports is the
	 * folder the importer must read - no album-nesting guesswork.
	 */
	private contentPathFor(batch: SlskdBatch): string {
		const remoteRoot = this.config.downloadPathRemote?.replace(/\/+$/, '');
		const destination = batch.options?.destination?.trim();
		const folder =
			destination || (batch.transfers[0] ? basenameOf(batch.transfers[0].filename) : '');
		if (!remoteRoot) return folder;
		return folder ? `${remoteRoot}/${folder.replace(/^\/+/, '')}` : remoteRoot;
	}

	private toDownloadInfo(batch: SlskdBatch): DownloadInfo {
		const size = totalSize(batch);
		const done = transferred(batch);
		const stalled = isStalledInPeerQueue(batch);
		const status = stalled ? 'stalled' : mapTransferState(batch);
		const downloadPath = this.contentPathFor(batch);
		const firstFailure = batch.transfers.find((transfer) =>
			transfer.state.toLowerCase().startsWith('failed')
		);
		const started = batch.transfers
			.map((transfer) => transfer.startedAt ?? transfer.requestedAt ?? null)
			.find((value) => Boolean(value));

		return {
			id: batch.id,
			name:
				batch.options?.destination?.split('/').pop() ||
				basenameOf(batch.transfers[0]?.filename ?? ''),
			// A sync protocol, not a torrent: the identity is slskd's batch id.
			hash: batch.id,
			progress: size > 0 ? Math.min(1, done / size) : 0,
			status,
			size,
			downloadSpeed: Math.round(
				batch.transfers.reduce((sum, transfer) => sum + (transfer.averageSpeed ?? 0), 0) /
					Math.max(1, batch.transfers.length)
			),
			uploadSpeed: 0,
			savePath: downloadPath,
			contentPath: downloadPath,
			category: batch.options?.destination?.split('/')[0],
			addedOn: started ? new Date(started) : undefined,
			// slskd never seeds, so a finished batch is always movable.
			canMoveFiles: status === 'completed',
			canBeRemoved: status === 'completed' || status === 'error',
			errorMessage: stalled
				? `Queued behind ${batch.username} with no movement for 15 minutes`
				: (firstFailure?.exception ?? undefined)
		};
	}
}

function basenameOf(remotePath: string): string {
	const parts = remotePath.split(/[\\/]/).filter(Boolean);
	return parts[parts.length - 1] ?? remotePath;
}

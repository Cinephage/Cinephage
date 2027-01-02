import { randomUUID } from 'node:crypto';
import { resolveGrabReason } from '#lib/server/downloads/grab-reason.js';
import type { GrabReason } from '#lib/types/grab-reason.js';
import type { DownloadInfo } from '#lib/server/downloadClients/core/interfaces.js';
import { and, eq, ne, notInArray } from 'drizzle-orm';
import { isShownLink } from '#lib/server/utils/urlSecurity.js';
import { db } from '#lib/server/db/index.js';
import { albums, artists, downloadQueue, tracks } from '#lib/server/db/schema.js';
import { getDownloadClientManager } from '#lib/server/downloadClients/DownloadClientManager.js';
import { downloadMonitor } from '#lib/server/downloadClients/monitoring/index.js';
import { createChildLogger } from '#lib/logging/index.js';
import { NotFoundError, ValidationError } from '#lib/errors/index.js';
import { getDownloadResolutionService } from '#lib/server/downloads/DownloadResolutionService.js';
import { resolveSeedLimits } from '#lib/server/downloads/seed-limits.js';
import { musicSearchService, type MusicReleaseCandidate } from './MusicSearchService.js';
import { musicQualityTags } from './music-quality.js';
import { soulseekSearchService } from './soulseek/SoulseekSearch.js';
import { sanitizeMusicSegment } from './paths.js';
import { skipsSongsAlreadyInLibrary } from './song-in-library.js';
import { musicImportService } from './MusicImportService.js';
import { musicStreamGrabService } from './MusicStreamGrabService.js';
import { parseMusicStreamUrl } from './stream-url.js';
import { publishGrab } from '#lib/server/notifications/core/app-events.js';
import { blocklistService } from '#lib/server/blocklist/BlocklistService.js';
import { currentAlbumTier, isMusicUpgrade } from './album-quality.js';
import { musicProfileService } from './MusicProfileService.js';
import { DebridHandler } from '#lib/server/downloads/handlers/DebridHandler.js';
import { getDefaultAcquisitionProtocol } from '#lib/server/settings/acquisition.js';
import { albumSavePath } from './save-path.js';
import { findTrustedDownloadOrigin } from '#lib/server/downloads/trustedDownloadOrigin.js';

const logger = createChildLogger({ module: 'MusicGrabService', logDomain: 'system' });

const NOTHING_TO_GRAB = 'No release passed the quality profile for this album';
const SOULSEEK_GONE = 'That Soulseek result is no longer available; search the album again';

export interface MusicGrabResult {
	/** Null for a stream grab: only a download client hands back a queue id. */
	queueId: string | null;
	/** Null for a stream grab, for the same reason. */
	downloadId: string | null;
	title: string;
	indexerName: string | null;
	size: number | null;
	/** Ladder rung of the release that was taken. */
	tierLabel: string | null;
}

/**
 * Grabbing a music release.
 *
 * Deliberately its own module rather than a branch inside the video grab
 * pipeline: that pipeline resolves a movie/series context and a video scoring
 * profile, and threading an album through it would make both paths worse. What
 * it *does* reuse is the two pieces that are already kind-neutral - the download
 * client abstraction and `downloadMonitor.addToQueue`, which now accepts a
 * spine `mediaItemId`.
 *
 * Selection is the profile's job: the search already ranks by the quality ladder,
 * so this takes the best **accepted** candidate and never re-ranks on seeders.
 */
export class MusicGrabService {
	private qualityFromCandidate(candidate: MusicReleaseCandidate) {
		return musicQualityTags({
			format: candidate.format,
			bitDepth: candidate.bitDepth,
			bitrateKbps: candidate.bitrateKbps,
			sampleRateHz: candidate.sampleRateKhz ? Math.round(candidate.sampleRateKhz * 1000) : null
		});
	}

	/** Hand a torrent release to the debrid provider; DebridPoll imports it. */
	private async grabViaDebrid(
		album: { id: string; mediaItemId: string },
		chosen: MusicReleaseCandidate,
		isAutomatic: boolean,
		isUpgrade: boolean,
		grabReason: GrabReason
	): Promise<MusicGrabResult> {
		const result = await new DebridHandler().handle(
			{
				release: {
					title: chosen.title,
					protocol: 'torrent',
					downloadUrl: chosen.downloadUrl ?? undefined,
					magnetUrl: chosen.magnetUrl ?? undefined,
					infoHash: chosen.infoHash ?? undefined,
					indexerId: chosen.indexerId ?? undefined,
					indexerName: chosen.indexerName ?? undefined,
					size: chosen.size ?? undefined
				},
				options: { isAutomatic, isUpgrade, grabReason }
			},
			{ mediaItemId: album.mediaItemId, quality: this.qualityFromCandidate(chosen) ?? {} }
		);
		if (!result.success || !result.queueId) {
			throw new ValidationError(result.error ?? 'The debrid provider did not accept the release');
		}

		publishGrab({
			albumId: album.id,
			releaseName: chosen.title,
			indexerName: chosen.indexerName ?? null
		});
		logger.info(
			{ albumId: album.id, queueId: result.queueId, title: chosen.title },
			'[MusicGrab] album grabbed (debrid)'
		);
		return {
			queueId: result.queueId,
			downloadId: result.hash ?? null,
			title: chosen.title,
			indexerName: chosen.indexerName,
			size: chosen.size,
			tierLabel: chosen.tierLabel ?? null
		};
	}

	/** A queue row already in flight for this album, if any. */
	activeQueueForMediaItem(mediaItemId: string): string | null {
		const row = db
			.select({ id: downloadQueue.id })
			.from(downloadQueue)
			.where(
				and(
					eq(downloadQueue.mediaItemId, mediaItemId),
					notInArray(downloadQueue.status, ['removed', 'failed', 'imported'])
				)
			)
			.get();
		return row?.id ?? null;
	}

	/**
	 * The import can leave songs that the library has out of what a search took. A
	 * person who picks a release while that is on its way wants files. An import
	 * that runs goes by the row as it was at its start, so that row stays the
	 * search's: the next pick finds it and gets the torrent. A debrid download is
	 * always imported whole and keeps its mark.
	 */
	private importWhole(queueId: string): void {
		if (musicImportService.isImporting(queueId)) return;
		db.update(downloadQueue)
			.set({ isAutomatic: false })
			.where(and(eq(downloadQueue.id, queueId), ne(downloadQueue.protocol, 'debrid')))
			.run();
	}

	/** Whether the client has a torrent because a search took it for this album. */
	private wasTakenBySearch(mediaItemId: string, infoHash: string): boolean {
		return Boolean(
			db
				.select({ id: downloadQueue.id })
				.from(downloadQueue)
				.where(
					and(
						eq(downloadQueue.mediaItemId, mediaItemId),
						eq(downloadQueue.infoHash, infoHash.toLowerCase()),
						eq(downloadQueue.status, 'imported'),
						eq(downloadQueue.isAutomatic, true),
						eq(downloadQueue.isUpgrade, false),
						ne(downloadQueue.protocol, 'debrid')
					)
				)
				.get()
		);
	}

	async grabAlbum(
		albumId: string,
		options: {
			releaseGuid?: string;
			/** The track whose list `releaseGuid` was picked from. */
			trackId?: string;
			candidate?: MusicReleaseCandidate;
			acquisitionProtocol?: 'default' | 'torrent' | 'debrid';
			isAutomatic?: boolean;
			grabReason?: GrabReason;
		} = {}
	): Promise<MusicGrabResult> {
		const album = db
			.select({
				id: albums.id,
				title: albums.title,
				mediaItemId: albums.mediaItemId,
				hasFile: albums.hasFile,
				artist: artists.name
			})
			.from(albums)
			.innerJoin(artists, eq(albums.artistId, artists.id))
			.where(eq(albums.id, albumId))
			.get();
		if (!album) throw new NotFoundError('Album', albumId);

		const active = this.activeQueueForMediaItem(album.mediaItemId);
		if (active) {
			if (!options.isAutomatic) this.importWhole(active);
			throw new ValidationError('This album already has a download in flight', {
				queueId: active
			});
		}

		const fromTrackList = await this.pickFromTrackList(
			album.id,
			options.trackId,
			options.releaseGuid
		);
		// Set for a release that the list of this song holds, and only then.
		const songTrackId = fromTrackList ? options.trackId : undefined;
		const chosen =
			options.candidate ??
			fromTrackList ??
			this.choose(
				(
					await musicSearchService.searchForAlbum(albumId, {
						// A release named by guid has to be found wherever it ranks: the
						// track and artist lists show releases the album list cuts.
						limit: Number.POSITIVE_INFINITY,
						// A Soulseek guid is only produced by the Soulseek search, so a
						// grab naming one has to ask that source for the file list again.
						soulseek: Boolean(options.releaseGuid?.startsWith('slskd-')),
						// A release an indexer listed may only come back for the name without
						// accents. A grab that names none keeps to the name as it is.
						askPlain:
							options.releaseGuid && !options.releaseGuid.startsWith('slskd-')
								? { unlessListed: options.releaseGuid }
								: undefined
					})
				).candidates,
				options.releaseGuid
			);
		if (!chosen) {
			throw new ValidationError(NOTHING_TO_GRAB);
		}

		const blocked = await blocklistService.isBlocklisted(
			{
				title: chosen.title,
				infoHash: chosen.infoHash ?? undefined,
				indexerId: chosen.indexerId ?? undefined
			},
			{ albumId: album.id }
		);
		if (blocked.blocked) {
			throw new ValidationError(blocked.reason ?? 'That release is blocklisted for this album');
		}

		// The Streamer releases the album to a source instead of a download
		// client. It is the same decision the movie streamer profile makes, and
		// the reason no torrent client is required for this branch.
		if (chosen.protocol === 'streaming') {
			const parsed = parseMusicStreamUrl(chosen.downloadUrl ?? '');
			if (!parsed || parsed.albumId !== album.id) {
				throw new ValidationError('The streaming release does not point at this album');
			}

			const result = await musicStreamGrabService.grabAlbumStream(
				album,
				chosen,
				resolveGrabReason(options, false)
			);
			return { queueId: null, downloadId: null, ...result };
		}

		if (
			!chosen.magnetUrl &&
			!chosen.downloadUrl &&
			!chosen.infoHash &&
			chosen.protocol !== 'soulseek'
		) {
			throw new ValidationError('The chosen release has no magnet, torrent URL or info hash');
		}

		// A better copy of an album that already has files replaces them on import,
		// whoever asked for it; otherwise every track would end up there twice.
		const tier = album.hasFile
			? currentAlbumTier(musicProfileService.resolveForAlbum(album.id), album.id)
			: null;
		const isUpgrade = tier !== null && isMusicUpgrade(chosen, tier);
		const grabReason = resolveGrabReason(options, isUpgrade);

		// A torrent, usenet or Soulseek row says that a search made it only for the
		// sake of the import, which asks while leaving songs out is switched on.
		const recordAsAutomatic = options.isAutomatic && skipsSongsAlreadyInLibrary();

		// Soulseek: a peer and its exact files, requested as one batch so the
		// album stays one queue row.
		if (chosen.protocol === 'soulseek') {
			const request = chosen.guid
				? await soulseekSearchService.resolveRequest(chosen.guid, {
						albumId,
						trackId: songTrackId
					})
				: null;
			if (!request) {
				throw new ValidationError(SOULSEEK_GONE);
			}

			const soulseekClient = await getDownloadClientManager().getClientForProtocol('soulseek');
			if (!soulseekClient) {
				throw new ValidationError('No enabled Soulseek (slskd) download client configured');
			}
			const { client: soulseekConfig, instance } = soulseekClient;
			if (!soulseekConfig.downloadPathRemote) {
				throw new ValidationError(
					`Download client "${soulseekConfig.name}" needs its remote downloads path set so the album can be imported`
				);
			}

			// One folder per album directly under slskd's downloads root: slskd
			// writes every requested file straight into the destination, so
			// without the album segment two albums would share one folder and the
			// importer would read both. The files stay there after the import, so
			// one song gets a folder of its own: in the one of the album, the next
			// download of that album would bring the song in again.
			const destination = songTrackId
				? `${sanitizeMusicSegment(chosen.title)} ${randomUUID().slice(0, 8)}`
				: `${sanitizeMusicSegment(album.artist)} - ${sanitizeMusicSegment(album.title)}`;

			const downloadId = await instance.addDownload({
				category: destination,
				title: chosen.title,
				soulseek: {
					username: request.username,
					files: request.files,
					destination
				}
			});
			if (!downloadId) {
				throw new ValidationError(
					'The download client did not return a download id; the release cannot be tracked'
				);
			}

			const queueItem = await downloadMonitor.addToQueue({
				downloadClientId: soulseekConfig.id,
				downloadId,
				title: chosen.title,
				indexerName: chosen.indexerName ?? undefined,
				protocol: 'soulseek',
				size: chosen.size ?? undefined,
				mediaItemId: album.mediaItemId,
				isAutomatic: recordAsAutomatic,
				isUpgrade,
				grabReason,
				quality: this.qualityFromCandidate(chosen),
				isAtClient: true
			});

			publishGrab({
				albumId: album.id,
				releaseName: chosen.title,
				indexerName: chosen.indexerName ?? null
			});
			logger.info(
				{
					albumId,
					queueId: queueItem.id,
					peer: request.username,
					files: request.files.length,
					destination
				},
				// A one-file request is a single song taken from the album a
				// track-at-a-time grab asked for.
				request.files.length === 1
					? '[MusicGrab] track grabbed (soulseek)'
					: '[MusicGrab] album grabbed (soulseek)'
			);
			return {
				queueId: queueItem.id,
				downloadId,
				title: chosen.title,
				indexerName: chosen.indexerName,
				size: chosen.size,
				tierLabel: chosen.tierLabel ?? null
			};
		}

		const protocol = chosen.protocol === 'usenet' ? 'usenet' : 'torrent';

		// The same rule as movies and TV: a manual grab takes the torrent client
		// unless debrid is picked, an automatic one follows the default setting.
		const requested = options.acquisitionProtocol ?? (options.isAutomatic ? 'default' : 'torrent');
		const via = requested === 'default' ? getDefaultAcquisitionProtocol() : requested;
		if (protocol === 'torrent' && via === 'debrid') {
			return this.grabViaDebrid(album, chosen, Boolean(options.isAutomatic), isUpgrade, grabReason);
		}
		const clientResult = await getDownloadClientManager().getClientForProtocol(protocol);
		if (!clientResult) {
			throw new ValidationError(
				protocol === 'usenet'
					? 'No enabled usenet download client configured'
					: 'No enabled torrent download client configured'
			);
		}
		const { client: clientConfig, instance } = clientResult;

		const categoryMap = (clientConfig.categoryMap ?? {}) as Record<string, string>;
		const category = categoryMap.music ?? '';
		if (!category && !instance.hasNoCategories) {
			throw new ValidationError(
				`Download client "${clientConfig.name}" has no music category configured`
			);
		}

		if (protocol === 'usenet') {
			const downloadId = await instance.addDownload({
				downloadUrl: chosen.downloadUrl ?? undefined,
				trustedDownloadOrigin: await findTrustedDownloadOrigin(
					chosen.downloadUrl,
					chosen.indexerId
				),
				title: chosen.title,
				category,
				paused: false
			});
			if (!downloadId) {
				throw new ValidationError(
					'The download client did not return a download id; the release cannot be tracked'
				);
			}
			const queueItem = await downloadMonitor.addToQueue({
				downloadClientId: clientConfig.id,
				downloadId,
				title: chosen.title,
				indexerId: chosen.indexerId ?? undefined,
				indexerName: chosen.indexerName ?? undefined,
				downloadUrl: chosen.downloadUrl ?? undefined,
				protocol: 'usenet',
				size: chosen.size ?? undefined,
				mediaItemId: album.mediaItemId,
				isAutomatic: recordAsAutomatic,
				isUpgrade,
				grabReason,
				quality: this.qualityFromCandidate(chosen),
				isAtClient: true
			});
			publishGrab({
				albumId: album.id,
				releaseName: chosen.title,
				indexerName: chosen.indexerName ?? null
			});
			logger.info(
				{ albumId, queueId: queueItem.id, title: chosen.title, tier: chosen.tierLabel, category },
				'[MusicGrab] album grabbed (usenet)'
			);
			return {
				queueId: queueItem.id,
				downloadId,
				title: chosen.title,
				indexerName: chosen.indexerName,
				size: chosen.size,
				tierLabel: chosen.tierLabel ?? null
			};
		}

		// Resolve the release before adding it. A tracker result often carries only
		// a .torrent URL, and the client returns no hash for a URL add - which would
		// leave a queue row nothing can track. Resolution fetches the torrent and
		// extracts the info hash, so the queue row is identifiable from the start.
		const resolved = await getDownloadResolutionService().resolve({
			downloadUrl: chosen.downloadUrl,
			magnetUrl: chosen.magnetUrl,
			infoHash: chosen.infoHash,
			indexerId: chosen.indexerId,
			title: chosen.title
		});
		if (!resolved.success) {
			throw new ValidationError(
				`Could not resolve the release: ${resolved.error ?? 'unknown error'}`
			);
		}

		// Save inside the client's mapped download root. A category can carry its
		// own save path on the client, and when that path sits outside the mapping
		// the files land where the importer cannot see them - the first live grab
		// did exactly that. One subdirectory per kind keeps them together. A
		// client without categories may have none, and then saves into the root.
		const savePath = albumSavePath(clientConfig.downloadPathRemote, category);

		const seedLimits = await resolveSeedLimits({
			indexerId: chosen.indexerId,
			client: clientConfig,
			release: { minimumRatio: chosen.minimumRatio, minimumSeedTime: chosen.minimumSeedTime }
		});

		let wasThere = false;
		const downloadId = await instance
			.addDownload({
				magnetUri: resolved.magnetUrl,
				torrentFile: resolved.torrentFile,
				infoHash: resolved.infoHash,
				downloadUrl:
					resolved.magnetUrl || resolved.torrentFile
						? undefined
						: (chosen.downloadUrl ?? undefined),
				category,
				savePath,
				title: chosen.title,
				paused: false,
				seedRatioLimit: seedLimits.ratio,
				seedTimeLimit: seedLimits.timeMinutes
			})
			.catch((error: Error & { existingTorrent?: DownloadInfo }) => {
				// The client refuses a torrent that it still has. The files that were left
				// out when a search took it are there for a person who picks it.
				const hash = error.existingTorrent?.hash;
				if (options.isAutomatic || !hash || !this.wasTakenBySearch(album.mediaItemId, hash)) {
					throw error;
				}
				wasThere = true;
				return hash;
			});
		if (!downloadId) {
			throw new ValidationError(
				'The download client did not return a download id; the release cannot be tracked'
			);
		}

		const queueItem = await downloadMonitor.addToQueue({
			downloadClientId: clientConfig.id,
			downloadId,
			infoHash: resolved.infoHash ?? chosen.infoHash ?? undefined,
			title: chosen.title,
			indexerId: chosen.indexerId ?? undefined,
			indexerName: chosen.indexerName ?? undefined,
			downloadUrl: chosen.downloadUrl ?? undefined,
			magnetUrl: chosen.magnetUrl ?? undefined,
			protocol: chosen.protocol ?? 'torrent',
			size: chosen.size ?? undefined,
			mediaItemId: album.mediaItemId,
			isAutomatic: recordAsAutomatic,
			isUpgrade,
			grabReason,
			quality: this.qualityFromCandidate(chosen),
			isAtClient: true,
			// A torrent that was already there keeps the rules it was added with.
			seedTimeGoal: wasThere ? undefined : seedLimits.timeMinutes
		});
		// A search that took the same torrent at this moment can have written the row.
		if (!options.isAutomatic && queueItem.isAutomatic) this.importWhole(queueItem.id);

		publishGrab({
			albumId: album.id,
			releaseName: chosen.title,
			indexerName: chosen.indexerName ?? null
		});

		logger.info(
			{
				albumId,
				queueId: queueItem.id,
				title: chosen.title,
				tier: chosen.tierLabel,
				category
			},
			'[MusicGrab] album grabbed'
		);

		return {
			queueId: queueItem.id,
			downloadId,
			title: chosen.title,
			indexerName: chosen.indexerName,
			size: chosen.size,
			tierLabel: chosen.tierLabel ?? null
		};
	}

	private isOnAlbum(trackId: string, albumId: string): boolean {
		const track = db
			.select({ id: tracks.id })
			.from(tracks)
			.where(and(eq(tracks.id, trackId), eq(tracks.albumId, albumId)))
			.get();
		return track !== undefined;
	}

	/**
	 * The release a person picked from the list of a track, or null when that
	 * list does not have it: the caller then asks the search for the album. The
	 * list of a track has releases which that search does not return, a single
	 * that names only the song and one file of a Soulseek peer. It can also lack
	 * a release of the album that it showed earlier.
	 */
	private async pickFromTrackList(
		albumId: string,
		trackId: string | undefined,
		releaseGuid: string | undefined
	): Promise<MusicReleaseCandidate | null> {
		if (!trackId || !releaseGuid || !this.isOnAlbum(trackId, albumId)) return null;

		// A Soulseek guid in this list names one file of one peer.
		const soulseek = releaseGuid.startsWith('slskd-');
		const { candidates } = await musicSearchService.searchForTrack(trackId, {
			// As in the search for an album: found wherever it ranks, and Soulseek
			// is asked only for one of its own files.
			limit: Number.POSITIVE_INFINITY,
			soulseek,
			reuseSoulseek: true
		});
		const picked = this.choose(candidates, releaseGuid);
		// The search for an album offers folders, never one file, so asking the
		// network again for it cannot find this one.
		if (!picked && soulseek) throw new ValidationError(SOULSEEK_GONE);
		return picked;
	}

	/**
	 * The best accepted candidate: the search already sorted by ladder rung, so
	 * the first accepted entry wins. An explicit guid lets a person pick one from
	 * the list without the profile overriding the choice.
	 */
	private choose(
		candidates: MusicReleaseCandidate[],
		releaseGuid?: string
	): MusicReleaseCandidate | null {
		if (releaseGuid) {
			// A guid can be the download link, which the search response redacts.
			return candidates.find((candidate) => isShownLink(candidate.guid, releaseGuid)) ?? null;
		}
		return candidates.find((candidate) => candidate.accepted) ?? null;
	}
}

export const musicGrabService = new MusicGrabService();

import parseTorrent from 'parse-torrent';
import { getDownloadClientManager } from '#lib/server/downloadClients/DownloadClientManager.js';
import { downloadMonitor } from '#lib/server/downloadClients/monitoring/index.js';
import { extractLanguagesFromFileName } from '#lib/server/indexers/parser/patterns/language.js';
import type { QueueQualityInfo } from '#lib/types/queue.js';
import { ReleaseParser } from '#lib/server/indexers/parser/ReleaseParser.js';
import { getDownloadResolutionService } from '../DownloadResolutionService.js';
import { parseEpisodePointerFromGuid, parseEpisodePointerFromTitle } from '../episode-pointer.js';
import type { EpisodePointerFileSelection } from '../episode-pointer.js';
import { resolveEpisodePackSelection } from '../episode-pack-selection.js';
import { resolveImportedScope } from '../imported-scope.js';
import { resolveSeedLimits } from '../seed-limits.js';
import { blocklistService } from '#lib/server/monitoring/specifications/BlocklistSpecification.js';
import { acquisitionService } from '#lib/server/acquisition/AcquisitionService.js';
import { getIndexerManager } from '#lib/server/indexers/IndexerManager.js';
import { createChildLogger } from '#lib/logging/index.js';
import type { GrabRequest, ResolvedContext, HandlerResult } from '../grab-types.js';
import type { DownloadInfo } from '#lib/server/downloadClients/core/interfaces.js';

const logger = createChildLogger({ module: 'TorrentHandler' });
const parser = new ReleaseParser();

const MAGNET_FALLBACK_DISABLED =
	'Magnet fallback is disabled for this indexer and no .torrent could be obtained, so the file list and the tracker announce would be lost. The grab will be retried.';

/**
 * Whether this indexer lets a grab that asked for a .torrent proceed on a magnet
 * instead. A definition that does not declare the setting, and a settings read
 * that fails, both keep the previous behaviour: allow the fallback and warn.
 */
async function magnetFallbackAllowed(indexerId: string | null | undefined): Promise<boolean> {
	if (!indexerId) return true;

	try {
		const indexerManager = await getIndexerManager();
		const config = await indexerManager.getIndexer(indexerId);
		const value = config?.settings?.magnetFallback;
		if (value === undefined || value === null) return true;
		return value !== false && value !== 'false' && value !== 0 && value !== '0';
	} catch (error) {
		logger.debug({ err: error, indexerId }, 'Could not read magnetFallback; allowing the fallback');
		return true;
	}
}

export class TorrentHandler {
	async handle(request: GrabRequest, resolved: ResolvedContext): Promise<HandlerResult> {
		const { release, options } = request;
		const { movieId, seriesId, episodeIds, seasonNumber, mediaType } = resolved;

		const clientManager = getDownloadClientManager();
		const clientResult = await clientManager.getClientForProtocol('torrent');

		if (!clientResult) {
			logger.warn({ title: release.title }, 'No enabled torrent download client configured');
			return { success: false, error: 'No enabled torrent download client configured' };
		}

		const { client: clientConfig, instance: clientInstance } = clientResult;

		const category = mediaType === 'movie' ? clientConfig.movieCategory : clientConfig.tvCategory;
		const paused = clientConfig.initialState === 'pause';

		const parsed = parser.parse(release.title);
		const quality: QueueQualityInfo = {
			resolution: parsed.resolution ?? undefined,
			source: parsed.source ?? undefined,
			codec: parsed.codec ?? undefined,
			hdr: parsed.hdr ?? undefined,
			languages: parsed.languages.length > 0 ? parsed.languages : undefined
		};

		// A tracker's declared requirement is a floor, not a default; the shared
		// composition keeps the grab and the queue retry in agreement.
		const seedLimits = await resolveSeedLimits({
			indexerId: release.indexerId,
			client: clientConfig,
			release: {
				minimumRatio: release.minimumRatio,
				minimumSeedTime: release.minimumSeedTime
			}
		});
		const seedRatioLimit = seedLimits.ratio;
		const seedTimeLimit = seedLimits.timeMinutes;

		const resolutionService = getDownloadResolutionService();
		const resolvedDownload = await resolutionService.resolve({
			downloadUrl: release.downloadUrl,
			magnetUrl: release.magnetUrl,
			infoHash: release.infoHash,
			indexerId: release.indexerId,
			title: release.title,
			commentsUrl: release.commentsUrl
		});

		if (!resolvedDownload.success) {
			logger.error(
				{ title: release.title, error: resolvedDownload.error },
				'Download resolution failed'
			);
			return { success: false, error: `Failed to resolve download: ${resolvedDownload.error}` };
		}

		// A magnet at grab time is a degraded grab: the .torrent carries the
		// file list, so without it no per-file selection can be applied and the
		// whole pack comes down. Warn once, here, whatever branch the release
		// takes - a season pack parses without an episode pointer, and the old
		// warning lived inside the pointer branch only (#663). `release.magnetUrl`
		// is set for indexers that publish magnets by design (public trackers),
		// so only a grab that asked for a torrent file lands here.
		//
		// An indexer may refuse the substitution instead (`magnetFallback:
		// false`): the .torrent also carries the announce URL and the topic
		// comment, and a magnet add that succeeds consumes the grab, while a
		// refused one is retried on monitoring's own schedule with another
		// chance at the file.
		if (
			!resolvedDownload.torrentFile &&
			resolvedDownload.magnetUrl &&
			release.downloadUrl &&
			!release.magnetUrl
		) {
			if (!(await magnetFallbackAllowed(release.indexerId))) {
				logger.warn(
					{
						title: release.title,
						indexerId: release.indexerId,
						seasonNumber,
						episodeIds,
						magnetOnly: true,
						perFileSelection: 'skipped'
					},
					'[TorrentHandler] Refusing a magnet-only grab: this indexer requires a .torrent'
				);
				return { success: false, error: MAGNET_FALLBACK_DISABLED };
			}

			logger.warn(
				{
					title: release.title,
					seasonNumber,
					episodeIds,
					magnetOnly: true,
					perFileSelection: 'skipped'
				},
				'[TorrentHandler] Grab resolved to a magnet: no file list, the whole pack will download'
			);
		}

		const episodePointerTarget =
			parseEpisodePointerFromGuid(release.guid) ?? parseEpisodePointerFromTitle(release.title);
		let pointerFileSelection: EpisodePointerFileSelection | undefined;
		let pointerEpisodeIds: string[] | undefined;
		let pointerSize: number | undefined;

		if (episodePointerTarget) {
			const supportsFileSelection =
				clientInstance.implementation === 'qbittorrent' ||
				clientInstance.implementation === 'transmission';
			if (!supportsFileSelection) {
				return {
					success: false,
					error: `Download client "${clientInstance.implementation}" does not support episode pointer downloads`
				};
			}

			if (resolvedDownload.torrentFile) {
				// A RuTracker/Kinozal season is a living topic: the pack is a
				// snapshot, and every wanted episode already inside it should come
				// down with the grab. Monitoring grabs fill the missing monitored
				// episodes of the season; interactive grabs stay single-episode.
				const packSelection = await resolveEpisodePackSelection({
					torrentFile: resolvedDownload.torrentFile,
					target: episodePointerTarget,
					seriesId,
					seasonNumber,
					targetEpisodeId: episodeIds?.[0],
					isAutomatic: options.isAutomatic ?? false
				});
				if (!packSelection.ok) {
					return { success: false, error: packSelection.error };
				}

				pointerFileSelection = packSelection.selection;
				pointerSize = packSelection.selection.selectedSize;
				if (packSelection.selection.episodeIds.length > 0) {
					pointerEpisodeIds = packSelection.selection.episodeIds;
				}
			} else {
				// No .torrent, so no file list to select against: the metadata that
				// carries it arrives separately over BEP 9 and may never arrive from
				// an idle swarm. Radarr and Sonarr never hit this because they do not
				// select files at grab time at all - they download the pack and let
				// the import step match filenames. Do the same rather than refusing a
				// grab the client can complete: add the magnet unselected and record
				// the whole requested episode scope so import knows what is coming.
				// (The magnet-only warning above already covers the log surface.)
				if (episodeIds && episodeIds.length > 0) {
					pointerEpisodeIds = episodeIds;
				}
			}
		}

		if (resolvedDownload.torrentFile) {
			try {
				const parsedTorrent = await parseTorrent(Buffer.from(resolvedDownload.torrentFile));
				if (
					parsedTorrent &&
					'files' in parsedTorrent &&
					Array.isArray(parsedTorrent.files) &&
					parsedTorrent.files.length > 0
				) {
					const { resolveBlockedExtensionsForQueueItem } =
						await import('#lib/server/settings/blocked-extensions.js');
					const { DANGEROUS_EXTENSIONS, EXECUTABLE_EXTENSIONS } =
						await import('#lib/config/constants.js');
					const userBlocked = await resolveBlockedExtensionsForQueueItem({
						movieId: movieId ?? null,
						seriesId: seriesId ?? null
					});
					const blockedExtensions = [
						...userBlocked,
						...DANGEROUS_EXTENSIONS,
						...EXECUTABLE_EXTENSIONS
					];

					const parsedFiles = parsedTorrent.files as Array<{ path?: string; name?: string }>;

					// Tier-3 language evidence: tokens from the torrent's actual file
					// names (stronger than the release title; still not ffprobe proof).
					const fileLanguageSet = new Set<string>();
					for (const f of parsedFiles) {
						const name =
							String(f.path || f.name || '')
								.split(/[\\/]/)
								.pop() ?? '';
						for (const tag of extractLanguagesFromFileName(name).languages) {
							if (tag === 'multi' || tag === 'orig') continue;
							fileLanguageSet.add(tag);
						}
					}
					if (fileLanguageSet.size > 0) quality.fileLanguages = [...fileLanguageSet];

					const matchedFiles = parsedFiles.filter((f) => {
						const fileName = String(f.path || f.name || '');
						const dotIndex = fileName.lastIndexOf('.');
						if (dotIndex === -1) return false;
						const ext = fileName.slice(dotIndex).toLowerCase();
						return blockedExtensions.includes(ext);
					});

					if (matchedFiles.length > 0) {
						const fileList = matchedFiles
							.map((f) =>
								String(f.path || f.name || '')
									.split('/')
									.pop()
							)
							.join(', ');
						const errorMessage = `Blocked extension detected: ${fileList}`;

						logger.info(
							{
								title: release.title,
								matchedFiles: matchedFiles.map((f) => String(f.path || f.name || '')),
								blockedExtensions: userBlocked
							},
							'Rejecting release due to blocked extensions (pre-grab check)'
						);

						try {
							await blocklistService.addToBlocklist(
								{
									title: release.title,
									infoHash: resolvedDownload.infoHash ?? release.infoHash,
									indexerId: release.indexerId,
									quality,
									size: release.size,
									protocol: 'torrent'
								},
								{
									movieId: movieId ?? undefined,
									seriesId: seriesId ?? undefined,
									episodeIds: episodeIds ?? undefined,
									reason: 'blocked_extension',
									message: errorMessage
								}
							);
						} catch {
							// blocklist failure is non-critical
						}

						return { success: false, error: errorMessage };
					}
				}
			} catch (parseError) {
				logger.debug(
					{
						title: release.title,
						error: parseError instanceof Error ? parseError.message : String(parseError)
					},
					'Could not parse torrent for pre-grab extension check, continuing'
				);
			}
		}

		// Post-resolution identity recheck (acquisition redesign): the grab
		// pipeline ran before this hash was resolvable (.torrent URLs reveal
		// it only after metadata fetch). Now that it is known, re-verify
		// against active intents, the queue, and import history BEFORE
		// submitting to the download client. Magnet-carried hashes were
		// already checked by the pipeline and the intent's identity.
		if (options.intentId && resolvedDownload.infoHash) {
			const { recheckResolvedIdentity } = await import('../identity-recheck.js');
			const recheck = await recheckResolvedIdentity(options.intentId, resolvedDownload.infoHash, {
				manual: options.isAutomatic === false
			});
			if (recheck.blocked) {
				acquisitionService.cancelIntent(options.intentId, recheck.reason);
				logger.info(
					{ title: release.title, infoHash: resolvedDownload.infoHash, reason: recheck.reason },
					'[TorrentHandler] Blocked duplicate after metadata resolution'
				);
				return { success: false, error: recheck.reason };
			}
		}

		let hash: string;
		let existingTorrent: DownloadInfo | null = null;

		try {
			hash = await clientInstance.addDownload({
				magnetUri: resolvedDownload.magnetUrl,
				torrentFile: resolvedDownload.torrentFile,
				infoHash: resolvedDownload.infoHash,
				category,
				paused,
				priority: clientConfig.recentPriority,
				seedRatioLimit,
				seedTimeLimit,
				fileSelection: pointerFileSelection
			});
		} catch (addError) {
			const isDuplicate = (addError as Error & { isDuplicate?: boolean }).isDuplicate;
			existingTorrent =
				(addError as Error & { existingTorrent?: DownloadInfo }).existingTorrent || null;

			if (isDuplicate && existingTorrent && episodePointerTarget) {
				// Check the queue row before touching the client: selecting files on a
				// torrent whose row already imported starts a download nothing will
				// ever import. The merge below repeats the same predicate, so a row
				// that flips to imported in between still refuses.
				const extendSelection =
					typeof clientInstance.extendFileSelection === 'function'
						? clientInstance.extendFileSelection.bind(clientInstance)
						: undefined;
				const canExtend = extendSelection
					? await downloadMonitor.canExtendQueueItem(existingTorrent.hash)
					: false;

				if (extendSelection && canExtend) {
					try {
						// Only touch file priorities when there is a selection to apply.
						// A whole-pack fallback grab has none, and an empty index list
						// would read as "deselect everything"; the torrent is already
						// downloading in full, so extending the queue scope is enough.
						if (pointerFileSelection) {
							await extendSelection(existingTorrent.hash, {
								fileIndices: pointerFileSelection.fileIndices,
								filePaths: pointerFileSelection.filePaths
							});
						}
						const updatedQueueItem = await downloadMonitor.extendQueueItemEpisodes(
							existingTorrent.hash,
							pointerEpisodeIds ?? episodeIds ?? [],
							pointerSize
						);
						if (!updatedQueueItem) {
							logger.warn(
								{ title: release.title, hash: existingTorrent.hash },
								'Queue item changed state during extension; files were selected but not recorded'
							);
						} else {
							logger.info(
								{
									title: release.title,
									hash: existingTorrent.hash,
									queueItemId: updatedQueueItem.id,
									episodes: updatedQueueItem.episodeIds?.length ?? 0
								},
								'Extended episode pointer file selection on existing torrent'
							);

							return {
								success: true,
								queueId: updatedQueueItem.id,
								hash: existingTorrent.hash,
								clientId: clientConfig.id,
								clientName: clientConfig.name,
								category,
								wasDuplicate: true
							};
						}
					} catch (extendError) {
						logger.warn(
							{
								title: release.title,
								hash: existingTorrent.hash,
								err: extendError
							},
							'Failed to extend episode pointer file selection on existing torrent'
						);
					}
				}

				// The row that carried this hash may already be post-import: the pack
				// delivered some episodes and this grab wants ones it did not (#663).
				// Extending the client's selection is still the right move, but the old
				// row is finished and import refuses a row it has already completed, so
				// the new scope needs a live row of its own to be picked up.
				const retryEpisodeIds = pointerEpisodeIds ?? episodeIds ?? [];
				const importedScope = await resolveImportedScope({
					infoHash: existingTorrent.hash,
					movieId,
					seriesId,
					episodeIds: retryEpisodeIds
				});

				if (
					extendSelection &&
					pointerFileSelection &&
					retryEpisodeIds.length > 0 &&
					!importedScope.satisfied
				) {
					try {
						await extendSelection(existingTorrent.hash, {
							fileIndices: pointerFileSelection.fileIndices,
							filePaths: pointerFileSelection.filePaths
						});

						const created = await downloadMonitor.addToQueue({
							downloadClientId: clientConfig.id,
							downloadId: existingTorrent.hash,
							infoHash: existingTorrent.hash,
							title: release.title,
							indexerId: release.indexerId,
							indexerName: release.indexerName,
							downloadUrl: release.downloadUrl,
							magnetUrl: resolvedDownload.magnetUrl || release.magnetUrl,
							protocol: 'torrent',
							movieId,
							seriesId,
							episodeIds: retryEpisodeIds,
							seasonNumber,
							quality,
							size: pointerSize ?? release.size,
							releaseGroup: parsed.releaseGroup ?? undefined,
							isAutomatic: options.isAutomatic ?? false,
							isUpgrade: options.isUpgrade ?? false,
							grabReason: options.grabReason
						});

						// addToQueue returns a concurrent row instead of creating one; merging
						// the scope keeps both shapes correct with one call.
						const retryRow =
							(await downloadMonitor.extendQueueItemEpisodes(
								existingTorrent.hash,
								retryEpisodeIds,
								pointerSize
							)) ?? created;

						logger.info(
							{
								title: release.title,
								hash: existingTorrent.hash,
								queueItemId: retryRow.id,
								episodes: retryEpisodeIds.length,
								alreadyImported: importedScope.coveredEpisodeIds.length
							},
							'Reused an imported season pack for episodes it had not delivered yet'
						);

						return {
							success: true,
							queueId: retryRow.id,
							hash: existingTorrent.hash,
							clientId: clientConfig.id,
							clientName: clientConfig.name,
							category,
							wasDuplicate: true
						};
					} catch (retryError) {
						logger.warn(
							{
								title: release.title,
								hash: existingTorrent.hash,
								err: retryError
							},
							'Failed to re-grab an imported season pack for its missing episodes'
						);
					}
				}

				return {
					success: false,
					error:
						'Episode pointer already exists in the client and its file selection could not be extended. Remove the existing torrent and retry.'
				};
			}

			if (isDuplicate && existingTorrent) {
				logger.info(
					{
						title: release.title,
						existingName: existingTorrent.name,
						existingStatus: existingTorrent.status,
						hash: existingTorrent.hash
					},
					'Handling duplicate torrent - linking to existing download'
				);
				hash = existingTorrent.hash;
			} else {
				throw addError;
			}
		}

		const infoHash = resolvedDownload.infoHash || hash;

		const queueItem = await downloadMonitor.addToQueue({
			downloadClientId: clientConfig.id,
			downloadId: hash || infoHash || resolvedDownload.magnetUrl || release.downloadUrl || '',
			infoHash: infoHash || undefined,
			title: release.title,
			indexerId: release.indexerId,
			indexerName: release.indexerName,
			downloadUrl: release.downloadUrl,
			magnetUrl: resolvedDownload.magnetUrl || release.magnetUrl,
			protocol: 'torrent',
			movieId,
			seriesId,
			episodeIds: pointerEpisodeIds ?? episodeIds,
			seasonNumber,
			quality,
			size: pointerSize ?? release.size,
			releaseGroup: parsed.releaseGroup ?? undefined,
			isAutomatic: options.isAutomatic ?? false,
			isUpgrade: options.isUpgrade ?? false,
			grabReason: options.grabReason,
			// A torrent that was already there keeps the rules it was added with.
			seedTimeGoal: existingTorrent ? undefined : seedTimeLimit
		});

		logger.info(
			{
				title: release.title,
				queueItemId: queueItem.id,
				wasDuplicate: !!existingTorrent
			},
			'Torrent grab completed'
		);

		return {
			success: true,
			queueId: queueItem.id,
			hash: hash || infoHash,
			clientId: clientConfig.id,
			clientName: clientConfig.name,
			category,
			wasDuplicate: !!existingTorrent
		};
	}
}

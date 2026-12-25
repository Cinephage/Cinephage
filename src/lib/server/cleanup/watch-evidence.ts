/**
 * Who watched what, from everywhere Cinephage can know it: the users of the
 * media servers and its own player.
 *
 * A cleanup rule deletes files on the strength of this, so it never guesses: a
 * media server that does not answer makes the whole collection fail.
 */

import { and, desc, eq } from 'drizzle-orm';
import { db } from '#lib/server/db/index.js';
import {
	episodeFiles,
	episodes,
	mediaServerSyncedItems,
	mediaServerSyncedRuns,
	movieFiles,
	movies,
	playbackProgress,
	series
} from '#lib/server/db/schema.js';
import { getMediaServerStatsSyncService } from '#lib/server/mediaServerStats/MediaServerStatsSyncService.js';
import { createStatsProvider } from '#lib/server/mediaServerStats/providers/index.js';
import { getMediaBrowserManager } from '#lib/server/notifications/mediabrowser/MediaBrowserManager.js';

/** The list of a server's titles is read again when it is older than this. */
const MAX_SYNC_AGE_MS = 24 * 60 * 60 * 1000;

export const movieKey = (tmdbId: number) => `movie:${tmdbId}`;
export const seriesKey = (tmdbId: number) => `series:${tmdbId}`;
export const episodeKey = (tmdbId: number, season: number, episode: number) =>
	`episode:${tmdbId}:${season}:${episode}`;

export class WatchEvidence {
	/** Titles a media server has: only for those does "nobody played it" mean anything. */
	readonly known = new Set<string>();
	readonly watched = new Set<string>();
	readonly favorites = new Set<string>();
	private readonly lastPlayed = new Map<string, number>();
	/** Played, but nobody can say when. */
	private readonly undated = new Set<string>();

	addPlay(key: string, date: string | null, finished: boolean): void {
		if (finished) this.watched.add(key);
		const time = date ? Date.parse(date) : NaN;
		if (Number.isNaN(time)) this.undated.add(key);
		else this.lastPlayed.set(key, Math.max(time, this.lastPlayed.get(key) ?? 0));
	}

	wasPlayed(key: string): boolean {
		return this.watched.has(key) || this.undated.has(key) || this.lastPlayed.has(key);
	}

	/** Null when it was never played, or when the date is not known. */
	lastPlayedAt(key: string): number | null {
		return this.lastPlayed.get(key) ?? null;
	}
}

export async function collectWatchEvidence(): Promise<WatchEvidence> {
	const evidence = new WatchEvidence();
	addOwnPlayback(evidence);
	for (const server of await getMediaBrowserManager().getEnabledServers()) {
		await refreshItems(server.id, server.name);
		const records = await createStatsProvider({
			host: server.host,
			apiKey: server.apiKey,
			serverId: server.id,
			serverType: server.serverType
		}).fetchWatchRecords();
		const keys = addSyncedItems(evidence, server.id);
		for (const record of records) {
			const key = keys.get(record.serverItemId);
			if (!key) continue;
			if (record.favorite) evidence.favorites.add(key);
			if (record.watched || record.lastPlayedDate) {
				evidence.addPlay(key, record.lastPlayedDate, record.watched);
			}
		}
	}
	return evidence;
}

function lastRunAt(serverId: string): number {
	const run = db
		.select({ completedAt: mediaServerSyncedRuns.completedAt })
		.from(mediaServerSyncedRuns)
		.where(
			and(
				eq(mediaServerSyncedRuns.serverId, serverId),
				eq(mediaServerSyncedRuns.status, 'completed')
			)
		)
		.orderBy(desc(mediaServerSyncedRuns.completedAt))
		.limit(1)
		.get();
	return run?.completedAt ? Date.parse(run.completedAt) : 0;
}

/** The ids in the play history are the server's own: they need its list of titles. */
async function refreshItems(serverId: string, name: string): Promise<void> {
	const isFresh = () => Date.now() - lastRunAt(serverId) < MAX_SYNC_AGE_MS;
	if (isFresh()) return;
	await getMediaServerStatsSyncService().syncServer(serverId);
	if (!isFresh()) throw new Error(`The titles of the media server "${name}" could not be read`);
}

/** Adds what is known of the linked account, and returns the server's ids by key. */
function addSyncedItems(evidence: WatchEvidence, serverId: string): Map<string, string> {
	const keys = new Map<string, string>();
	const items = db
		.select({
			serverItemId: mediaServerSyncedItems.serverItemId,
			itemType: mediaServerSyncedItems.itemType,
			tmdbId: mediaServerSyncedItems.tmdbId,
			season: mediaServerSyncedItems.seasonNumber,
			episode: mediaServerSyncedItems.episodeNumber,
			isPlayed: mediaServerSyncedItems.isPlayed,
			lastPlayedDate: mediaServerSyncedItems.lastPlayedDate
		})
		.from(mediaServerSyncedItems)
		.where(eq(mediaServerSyncedItems.serverId, serverId))
		.all();
	for (const item of items) {
		if (!item.tmdbId) continue;
		let key: string;
		if (item.itemType === 'movie') key = movieKey(item.tmdbId);
		else if (item.itemType === 'series') key = seriesKey(item.tmdbId);
		else if (item.itemType === 'episode' && item.season !== null && item.episode !== null) {
			key = episodeKey(item.tmdbId, item.season, item.episode);
		} else continue;
		keys.set(item.serverItemId, key);
		evidence.known.add(key);
		if (item.isPlayed || item.lastPlayedDate) {
			evidence.addPlay(key, item.lastPlayedDate, Boolean(item.isPlayed));
		}
	}
	return keys;
}

/** What was played in Cinephage itself. */
function addOwnPlayback(evidence: WatchEvidence): void {
	const progress = db.select().from(playbackProgress).all();
	if (progress.length === 0) return;

	const movieByFile = new Map(
		db
			.select({ fileId: movieFiles.id, tmdbId: movies.tmdbId })
			.from(movieFiles)
			.innerJoin(movies, eq(movieFiles.movieId, movies.id))
			.all()
			.map(({ fileId, tmdbId }) => [fileId, [movieKey(tmdbId)]])
	);
	const keyByEpisode = new Map(
		db
			.select({
				id: episodes.id,
				season: episodes.seasonNumber,
				episode: episodes.episodeNumber,
				tmdbId: series.tmdbId
			})
			.from(episodes)
			.innerJoin(series, eq(episodes.seriesId, series.id))
			.all()
			.map(({ id, season, episode, tmdbId }) => [id, episodeKey(tmdbId, season, episode)])
	);
	const episodesByFile = new Map(
		db
			.select({ fileId: episodeFiles.id, episodeIds: episodeFiles.episodeIds })
			.from(episodeFiles)
			.all()
			.map(({ fileId, episodeIds }) => [
				fileId,
				(episodeIds ?? []).flatMap((id) => keyByEpisode.get(id) ?? [])
			])
	);

	for (const { kind, fileId, completed, updatedAt } of progress) {
		const keys = (kind === 'movie' ? movieByFile : episodesByFile).get(fileId) ?? [];
		for (const key of keys) evidence.addPlay(key, updatedAt, completed);
	}
}

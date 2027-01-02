import { db } from '#lib/server/db/index.js';
import { blocklist, indexers } from '#lib/server/db/schema.js';
import { eq, ne, or, and, gt, isNull, lte, not, inArray, notInArray, count } from 'drizzle-orm';

export type BlocklistReason =
	| 'download_failed'
	| 'import_failed'
	| 'quality_mismatch'
	| 'manual'
	| 'duplicate'
	| 'bad_release'
	| 'blocked_extension';

export interface BlocklistCheckRelease {
	title: string;
	score?: number;
	size?: number;
	quality?: {
		resolution?: string;
		source?: string;
		codec?: string;
		hdr?: string;
	};
	indexerId?: string;
	infoHash?: string;
	downloadUrl?: string;
	magnetUrl?: string;
	protocol?: 'torrent' | 'usenet' | 'streaming' | string;
}

export interface BlocklistCheckOptions {
	movieId?: string;
	seriesId?: string;
	albumId?: string;
	/** Entries with one of these reasons do not count. */
	ignoreReasons?: BlocklistReason[];
}

export interface BlocklistCheckResult {
	blocked: boolean;
	reason?: string;
}

export interface BlocklistAddRelease {
	title: string;
	infoHash?: string;
	indexerId?: string;
	quality?: {
		resolution?: string;
		source?: string;
		codec?: string;
		hdr?: string;
	};
	size?: number;
	protocol?: string;
}

export interface BlocklistAddOptions {
	movieId?: string;
	seriesId?: string;
	albumId?: string;
	episodeIds?: string[];
	reason: BlocklistReason;
	message?: string;
	expiresInHours?: number;
}

export interface BlocklistImportEntry {
	title: string;
	movieId?: string;
	seriesId?: string;
	reason: BlocklistReason;
	message?: string;
	quality?: { resolution?: string; source?: string };
	protocol?: string;
	createdAt?: string;
}

export interface BlocklistQueryOptions {
	movieId?: string;
	seriesId?: string;
	albumId?: string;
	reason?: string;
	protocol?: string;
	activeOnly?: boolean;
	search?: string;
	limit?: number;
	offset?: number;
}

export interface BlocklistCountOptions {
	movieId?: string;
	seriesId?: string;
	albumId?: string;
	reason?: string;
	protocol?: string;
	activeOnly?: boolean;
	search?: string;
}

class BlocklistService {
	private static instance: BlocklistService;

	static getInstance(): BlocklistService {
		if (!BlocklistService.instance) {
			BlocklistService.instance = new BlocklistService();
		}
		return BlocklistService.instance;
	}

	async isBlocklisted(
		release: BlocklistCheckRelease,
		options: BlocklistCheckOptions
	): Promise<BlocklistCheckResult> {
		const now = new Date().toISOString();

		const conditions = [];

		if (release.infoHash) {
			conditions.push(eq(blocklist.infoHash, release.infoHash));
		}

		if (release.title) {
			conditions.push(eq(blocklist.sourceTitle, release.title));
		}

		if (conditions.length === 0) {
			return { blocked: false };
		}

		const entries = await db.query.blocklist.findMany({
			where: and(
				or(...conditions),
				options.movieId ? eq(blocklist.movieId, options.movieId) : undefined,
				options.seriesId ? eq(blocklist.seriesId, options.seriesId) : undefined,
				options.albumId ? eq(blocklist.albumId, options.albumId) : undefined,
				or(isNull(blocklist.expiresAt), gt(blocklist.expiresAt, now)),
				options.ignoreReasons?.length
					? notInArray(blocklist.reason, options.ignoreReasons)
					: undefined,
				release.indexerId
					? or(isNull(blocklist.indexerId), eq(blocklist.indexerId, release.indexerId))
					: undefined
			),
			limit: 1
		});

		if (entries.length > 0) {
			const entry = entries[0];
			return {
				blocked: true,
				reason: `Blocklisted: ${entry.reason}${entry.message ? ` - ${entry.message}` : ''}`
			};
		}

		return { blocked: false };
	}

	async getBlockedIdentifiers(
		movieId?: string,
		seriesId?: string,
		albumId?: string
	): Promise<{ blockedHashes: Set<string>; blockedTitles: Set<string> }> {
		const now = new Date().toISOString();

		const entries = await db.query.blocklist.findMany({
			where: and(
				movieId ? eq(blocklist.movieId, movieId) : undefined,
				seriesId ? eq(blocklist.seriesId, seriesId) : undefined,
				albumId ? eq(blocklist.albumId, albumId) : undefined,
				or(isNull(blocklist.expiresAt), gt(blocklist.expiresAt, now))
			),
			columns: { infoHash: true, sourceTitle: true }
		});

		const blockedHashes = new Set(entries.map((e) => e.infoHash).filter(Boolean) as string[]);
		const blockedTitles = new Set(entries.map((e) => e.sourceTitle).filter(Boolean) as string[]);

		return { blockedHashes, blockedTitles };
	}

	addToBlocklist(release: BlocklistAddRelease, options: BlocklistAddOptions): string {
		const expiresAt = options.expiresInHours
			? new Date(Date.now() + options.expiresInHours * 60 * 60 * 1000).toISOString()
			: null;

		const dedupConditions = [eq(blocklist.title, release.title)];
		if (options.movieId) dedupConditions.push(eq(blocklist.movieId, options.movieId));
		if (options.seriesId) dedupConditions.push(eq(blocklist.seriesId, options.seriesId));
		if (options.albumId) dedupConditions.push(eq(blocklist.albumId, options.albumId));
		if (release.infoHash) dedupConditions.push(eq(blocklist.infoHash, release.infoHash));
		else if (release.indexerId)
			dedupConditions.push(
				or(eq(blocklist.indexerId, release.indexerId), isNull(blocklist.indexerId))!
			);

		// A person's block is not replaced by an automatic entry, or it would end when that one does
		const personsBlock =
			options.reason === 'manual'
				? undefined
				: and(
						eq(blocklist.reason, 'manual'),
						or(isNull(blocklist.expiresAt), gt(blocklist.expiresAt, new Date().toISOString()))
					);

		// Queue and history rows keep the id of an indexer after it is deleted
		const indexer = release.indexerId
			? db
					.select({ id: indexers.id })
					.from(indexers)
					.where(eq(indexers.id, release.indexerId))
					.get()
			: undefined;

		// Both writes or neither: a failure must not lose the earlier entry or leave it beside the new one
		return db.transaction((tx) => {
			const [entry] = tx
				.insert(blocklist)
				.values({
					title: release.title,
					infoHash: release.infoHash ?? null,
					indexerId: indexer?.id ?? null,
					movieId: options.movieId ?? null,
					seriesId: options.seriesId ?? null,
					albumId: options.albumId ?? null,
					episodeIds: options.episodeIds ?? null,
					reason: options.reason,
					message: options.message ?? null,
					sourceTitle: release.title,
					quality: release.quality ?? null,
					size: release.size ?? null,
					protocol: release.protocol ?? null,
					expiresAt
				})
				.returning()
				.all();

			tx.delete(blocklist)
				.where(
					and(
						...dedupConditions,
						ne(blocklist.id, entry.id),
						personsBlock ? not(personsBlock) : undefined
					)
				)
				.run();

			return entry.id;
		});
	}

	/**
	 * Adds the blocks of another app. A release that is blocked for the same title
	 * already keeps the entry it has. Returns how many were added.
	 */
	importEntries(entries: BlocklistImportEntry[]): number {
		const keyOf = (title: string | null, movieId?: string | null, seriesId?: string | null) =>
			JSON.stringify([title, movieId ?? null, seriesId ?? null]);
		const blocked = new Set(
			db
				.select({
					title: blocklist.sourceTitle,
					movieId: blocklist.movieId,
					seriesId: blocklist.seriesId
				})
				.from(blocklist)
				.where(or(isNull(blocklist.expiresAt), gt(blocklist.expiresAt, new Date().toISOString())))
				.all()
				.map(({ title, movieId, seriesId }) => keyOf(title, movieId, seriesId))
		);
		const added = entries.filter(({ title, movieId, seriesId }) => {
			const key = keyOf(title, movieId, seriesId);
			if (blocked.has(key)) return false;
			blocked.add(key);
			return true;
		});
		db.transaction((tx) => {
			for (const { title, ...entry } of added) {
				tx.insert(blocklist)
					.values({ ...entry, title, sourceTitle: title })
					.run();
			}
		});
		return added.length;
	}

	async removeFromBlocklist(id: string): Promise<void> {
		await db.delete(blocklist).where(eq(blocklist.id, id));
	}

	async clearMovieBlocklist(movieId: string): Promise<void> {
		await db.delete(blocklist).where(eq(blocklist.movieId, movieId));
	}

	async clearSeriesBlocklist(seriesId: string): Promise<void> {
		await db.delete(blocklist).where(eq(blocklist.seriesId, seriesId));
	}

	async clearAlbumBlocklist(albumId: string): Promise<void> {
		await db.delete(blocklist).where(eq(blocklist.albumId, albumId));
	}

	async getBlocklist(options?: BlocklistQueryOptions): Promise<(typeof blocklist.$inferSelect)[]> {
		const conditions = [];

		if (options?.movieId) conditions.push(eq(blocklist.movieId, options.movieId));
		if (options?.seriesId) conditions.push(eq(blocklist.seriesId, options.seriesId));
		if (options?.albumId) conditions.push(eq(blocklist.albumId, options.albumId));
		if (options?.reason) conditions.push(eq(blocklist.reason, options.reason));
		if (options?.protocol) conditions.push(eq(blocklist.protocol, options.protocol));
		if (options?.activeOnly) {
			const now = new Date().toISOString();
			conditions.push(or(isNull(blocklist.expiresAt), gt(blocklist.expiresAt, now)));
		}

		return db.query.blocklist.findMany({
			where: conditions.length > 0 ? and(...conditions) : undefined,
			limit: options?.limit ?? 100,
			offset: options?.offset ?? 0,
			orderBy: (blocklist, { desc }) => [desc(blocklist.createdAt)]
		});
	}

	async cleanExpiredEntries(): Promise<number> {
		const now = new Date().toISOString();
		await db.delete(blocklist).where(lte(blocklist.expiresAt, now));

		return 0;
	}

	async getBlocklistCount(options?: BlocklistCountOptions): Promise<number> {
		const conditions = [];

		if (options?.movieId) conditions.push(eq(blocklist.movieId, options.movieId));
		if (options?.seriesId) conditions.push(eq(blocklist.seriesId, options.seriesId));
		if (options?.reason) conditions.push(eq(blocklist.reason, options.reason));
		if (options?.protocol) conditions.push(eq(blocklist.protocol, options.protocol));
		if (options?.activeOnly) {
			const now = new Date().toISOString();
			conditions.push(or(isNull(blocklist.expiresAt), gt(blocklist.expiresAt, now)));
		}

		const [result] = await db
			.select({ count: count() })
			.from(blocklist)
			.where(conditions.length > 0 ? and(...conditions) : undefined);

		return result.count;
	}

	async removeFromBlocklistByIds(ids: string[]): Promise<void> {
		if (ids.length === 0) return;
		for (let i = 0; i < ids.length; i += 500) {
			await db.delete(blocklist).where(inArray(blocklist.id, ids.slice(i, i + 500)));
		}
	}

	async updateExpiry(id: string, expiresInHours: number | null): Promise<void> {
		const expiresAt =
			expiresInHours !== null
				? new Date(Date.now() + expiresInHours * 60 * 60 * 1000).toISOString()
				: null;
		await db.update(blocklist).set({ expiresAt }).where(eq(blocklist.id, id));
	}
}

export const blocklistService = BlocklistService.getInstance();

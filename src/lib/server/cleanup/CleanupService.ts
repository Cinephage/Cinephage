/**
 * Deletes what was watched, or never played, by the rules an admin wrote.
 *
 * There is no rule by default, a new one is off, and changing what one matches
 * turns it off again. A title is announced for some days before it is deleted,
 * and is let go of as soon as it no longer matches: somebody plays it, keeps it,
 * makes it a favorite, or a torrent client holds it.
 */

import { existsSync } from 'node:fs';
import { readdir, rm } from 'node:fs/promises';
import { basename, dirname, extname, join } from 'node:path';
import { and, asc, desc, eq, inArray, isNotNull, isNull, lt } from 'drizzle-orm';
import { db } from '#lib/server/db/index.js';
import {
	cleanupItems,
	cleanupKeeps,
	cleanupRules,
	episodeFiles,
	episodes,
	libraries,
	mediaBrowserServers,
	movieFiles,
	movies,
	rootFolders,
	series,
	type CleanupRuleRecord
} from '#lib/server/db/schema.js';
import { isVideoFile } from '#lib/config/constants.js';
import { NotFoundError } from '#lib/errors/index.js';
import { createChildLogger } from '#lib/logging/index.js';
import { importService } from '#lib/server/downloadClients/import/index.js';
import { libraryMediaEvents } from '#lib/server/library/LibraryMediaEvents.js';
import { libraryOperationLock } from '#lib/server/library/library-operation-lock.js';
import {
	forgetEntity,
	releaseUnmatchedTracking,
	removeEntityFromDisk
} from '#lib/server/library/library-removal.js';
import { publishCleanupEvent } from '#lib/server/notifications/core/app-events.js';
import { getRequestNotificationService } from '#lib/server/requests/RequestNotificationService.js';
import { getFileManagementSettings } from '#lib/server/settings/file-management.js';
import type {
	CleanupBlocker,
	CleanupCriteria,
	CleanupKind,
	CleanupMatch,
	CleanupOverview,
	CleanupRule,
	CleanupRuleInput
} from '#lib/shared/cleanup.js';
import { TorrentGuard } from './torrent-guard.js';
import {
	collectWatchEvidence,
	episodeKey,
	movieKey,
	seriesKey,
	type WatchEvidence
} from './watch-evidence.js';

const logger = createChildLogger({ module: 'CleanupService', logDomain: 'system' });

const DAY_MS = 24 * 60 * 60 * 1000;
/** How long the list of deleted titles goes back. */
const HISTORY_DAYS = 90;

/** A match, with what deleting it takes. */
interface Target extends CleanupMatch {
	fileIds: string[];
	rootPath: string;
	mediaPath: string;
}

/** What the rules are judged with: read once per run. */
interface Facts {
	evidence: WatchEvidence;
	torrents: TorrentGuard;
	keeps: Set<string>;
	now: number;
}

const episodeLabel = (season: number, numbers: number[]) =>
	`S${String(season).padStart(2, '0')}${numbers.map((n) => `E${String(n).padStart(2, '0')}`).join('')}`;

const withYear = (title: string, year: number | null) => (year ? `${title} (${year})` : title);

export class CleanupService {
	private running: Promise<{ scheduled: number; deleted: number; errors: number }> | null = null;

	// ---------------------------------------------------------------------------
	// Rules
	// ---------------------------------------------------------------------------

	overview(): CleanupOverview {
		const items = {
			id: cleanupItems.id,
			kind: cleanupItems.kind,
			mediaId: cleanupItems.mediaId,
			title: cleanupItems.title,
			size: cleanupItems.size,
			dueAt: cleanupItems.dueAt,
			deletedAt: cleanupItems.deletedAt
		};
		return {
			rules: db.select().from(cleanupRules).orderBy(asc(cleanupRules.createdAt)).all(),
			scheduled: db
				.select(items)
				.from(cleanupItems)
				.where(isNull(cleanupItems.deletedAt))
				.orderBy(asc(cleanupItems.dueAt), asc(cleanupItems.title))
				.all(),
			deleted: db
				.select(items)
				.from(cleanupItems)
				.where(isNotNull(cleanupItems.deletedAt))
				.orderBy(desc(cleanupItems.deletedAt))
				.limit(100)
				.all(),
			keeps: this.listKeeps(),
			libraries: db
				.select({ id: libraries.id, name: libraries.name, mediaType: libraries.mediaType })
				.from(libraries)
				.where(inArray(libraries.mediaType, ['movie', 'tv']))
				.orderBy(asc(libraries.name))
				.all() as CleanupOverview['libraries'],
			hasMediaServer: Boolean(
				db
					.select({ id: mediaBrowserServers.id })
					.from(mediaBrowserServers)
					.where(eq(mediaBrowserServers.enabled, true))
					.limit(1)
					.get()
			)
		};
	}

	/** A new rule is off until somebody has seen what it would delete. */
	createRule(input: CleanupRuleInput): CleanupRule {
		return db
			.insert(cleanupRules)
			.values({ ...input, enabled: false })
			.returning()
			.get();
	}

	updateRule(id: string, input: CleanupRuleInput): CleanupRule {
		const rule = this.getRule(id);
		const sameTitles = (['scope', 'condition', 'days', 'action', 'libraryId'] as const).every(
			(field) => rule[field] === input[field]
		);
		// It would delete other titles than the ones somebody agreed to.
		if (!sameTitles) this.unschedule(id);
		return db
			.update(cleanupRules)
			.set({ ...input, enabled: rule.enabled && sameTitles })
			.where(eq(cleanupRules.id, id))
			.returning()
			.get();
	}

	setEnabled(id: string, enabled: boolean): CleanupRule {
		this.getRule(id);
		if (!enabled) this.unschedule(id);
		return db
			.update(cleanupRules)
			.set({ enabled })
			.where(eq(cleanupRules.id, id))
			.returning()
			.get();
	}

	deleteRule(id: string): void {
		this.getRule(id);
		this.unschedule(id);
		db.delete(cleanupRules).where(eq(cleanupRules.id, id)).run();
	}

	private getRule(id: string): CleanupRuleRecord {
		const rule = db.select().from(cleanupRules).where(eq(cleanupRules.id, id)).get();
		if (!rule) throw new NotFoundError('Cleanup rule', id);
		return rule;
	}

	private unschedule(ruleId: string): void {
		db.delete(cleanupItems)
			.where(and(eq(cleanupItems.ruleId, ruleId), isNull(cleanupItems.deletedAt)))
			.run();
	}

	// ---------------------------------------------------------------------------
	// Titles to keep
	// ---------------------------------------------------------------------------

	isKept(kind: 'movie' | 'series', mediaId: string): boolean {
		return Boolean(
			db
				.select({ mediaId: cleanupKeeps.mediaId })
				.from(cleanupKeeps)
				.where(and(eq(cleanupKeeps.kind, kind), eq(cleanupKeeps.mediaId, mediaId)))
				.get()
		);
	}

	/** Null when there is no rule, so that nobody is asked about a feature they do not use. */
	keepState(kind: 'movie' | 'series', mediaId: string): boolean | null {
		const rule = db.select({ id: cleanupRules.id }).from(cleanupRules).limit(1).get();
		return rule ? this.isKept(kind, mediaId) : null;
	}

	setKept(kind: 'movie' | 'series', mediaId: string, kept: boolean): void {
		if (!kept) {
			db.delete(cleanupKeeps)
				.where(and(eq(cleanupKeeps.kind, kind), eq(cleanupKeeps.mediaId, mediaId)))
				.run();
			return;
		}
		const table = kind === 'movie' ? movies : series;
		if (!db.select({ id: table.id }).from(table).where(eq(table.id, mediaId)).get()) {
			throw new NotFoundError(kind === 'movie' ? 'Movie' : 'Series', mediaId);
		}
		db.insert(cleanupKeeps).values({ kind, mediaId }).onConflictDoNothing().run();
		// Keeping a series keeps its episodes too.
		db.delete(cleanupItems)
			.where(
				and(
					isNull(cleanupItems.deletedAt),
					eq(cleanupItems.mediaId, mediaId),
					inArray(cleanupItems.kind, kind === 'movie' ? ['movie'] : ['series', 'episode'])
				)
			)
			.run();
	}

	private listKeeps(): CleanupOverview['keeps'] {
		const kept = (kind: 'movie' | 'series', table: typeof movies | typeof series) =>
			db
				.select({ mediaId: table.id, title: table.title, year: table.year })
				.from(cleanupKeeps)
				.innerJoin(table, and(eq(cleanupKeeps.kind, kind), eq(cleanupKeeps.mediaId, table.id)))
				.all()
				.map(({ mediaId, title, year }) => ({ kind, mediaId, title: withYear(title, year) }));
		return [...kept('movie', movies), ...kept('series', series)].sort((a, b) =>
			a.title.localeCompare(b.title)
		);
	}

	// ---------------------------------------------------------------------------
	// Running
	// ---------------------------------------------------------------------------

	/** What a rule would delete today, and what it would leave alone and why. */
	async preview(criteria: CleanupCriteria): Promise<CleanupMatch[]> {
		const targets = await this.match(criteria, await this.collectFacts());
		return targets.map(
			({ kind, targetId, mediaId, title, size, lastPlayedAt, blocker }): CleanupMatch => ({
				kind,
				targetId,
				mediaId,
				title,
				size,
				lastPlayedAt,
				blocker
			})
		);
	}

	/** Announces what the rules match, and deletes what was announced long enough ago. */
	run(
		checkCancelled: () => void = () => {}
	): Promise<{ scheduled: number; deleted: number; errors: number }> {
		this.running ??= this.runRules(checkCancelled).finally(() => (this.running = null));
		return this.running;
	}

	private async runRules(checkCancelled: () => void) {
		const totals = { scheduled: 0, deleted: 0, errors: 0 };
		db.delete(cleanupItems)
			.where(lt(cleanupItems.deletedAt, new Date(Date.now() - HISTORY_DAYS * DAY_MS).toISOString()))
			.run();
		const rules = db.select().from(cleanupRules).where(eq(cleanupRules.enabled, true)).all();
		if (rules.length === 0) return totals;

		const facts = await this.collectFacts();
		const announced: { title: string; dueAt: string; size: number }[] = [];
		const deleted: { title: string; size: number }[] = [];

		for (const rule of rules) {
			checkCancelled();
			const targets = new Map(
				(await this.match(rule, facts))
					.filter(({ blocker }) => blocker === null)
					.map((target) => [target.targetId, target])
			);
			const waiting = db
				.select()
				.from(cleanupItems)
				.where(and(eq(cleanupItems.ruleId, rule.id), isNull(cleanupItems.deletedAt)))
				.all();

			for (const item of waiting) {
				checkCancelled();
				const target = targets.get(item.targetId);
				if (!target) {
					db.delete(cleanupItems).where(eq(cleanupItems.id, item.id)).run();
					continue;
				}
				targets.delete(item.targetId);
				if (Date.parse(item.dueAt) > facts.now) continue;
				try {
					const done = await libraryOperationLock.withLock('library cleanup', async () => {
						// Kept, or its rule turned off, since the run started.
						if (!this.isAnnounced(item.id)) return false;
						await this.deleteTarget(target, rule.action);
						return true;
					});
					if (!done) continue;
				} catch (error) {
					// It stays announced, and is tried again tomorrow.
					totals.errors += 1;
					logger.warn({ err: error, title: item.title }, '[Cleanup] Could not delete a title');
					continue;
				}
				logger.info({ title: item.title, rule: rule.name }, '[Cleanup] Deleted a title');
				db.update(cleanupItems)
					.set({ deletedAt: new Date().toISOString(), size: target.size })
					.where(eq(cleanupItems.id, item.id))
					.run();
				deleted.push(target);
			}

			// Turned off, or deleted, since the run started.
			const current = db.select().from(cleanupRules).where(eq(cleanupRules.id, rule.id)).get();
			if (!current?.enabled) continue;
			const dueAt = new Date(facts.now + current.graceDays * DAY_MS).toISOString();
			for (const target of targets.values()) {
				if (this.isScheduled(target)) continue;
				db.insert(cleanupItems)
					.values({
						ruleId: rule.id,
						kind: target.kind,
						targetId: target.targetId,
						mediaId: target.mediaId,
						title: target.title,
						size: target.size,
						dueAt
					})
					.run();
				announced.push({ title: target.title, size: target.size, dueAt });
			}
		}

		totals.scheduled = announced.length;
		totals.deleted = deleted.length;
		await this.announce(announced, deleted);
		return totals;
	}

	private isAnnounced(itemId: string): boolean {
		return Boolean(
			db
				.select({ id: cleanupItems.id })
				.from(cleanupItems)
				.where(and(eq(cleanupItems.id, itemId), isNull(cleanupItems.deletedAt)))
				.get()
		);
	}

	/** Another rule may have announced it already. */
	private isScheduled({ kind, targetId }: Target): boolean {
		return Boolean(
			db
				.select({ id: cleanupItems.id })
				.from(cleanupItems)
				.where(
					and(
						eq(cleanupItems.kind, kind),
						eq(cleanupItems.targetId, targetId),
						isNull(cleanupItems.deletedAt)
					)
				)
				.get()
		);
	}

	private async announce(
		scheduled: { title: string; dueAt: string; size: number }[],
		deleted: { title: string; size: number }[]
	): Promise<void> {
		if (scheduled.length > 0) {
			const feed = getRequestNotificationService();
			await feed.addToFeed(await feed.adminIds(), 'cleanup_scheduled', {
				title:
					scheduled.length === 1
						? scheduled[0].title
						: `${scheduled[0].title} +${scheduled.length - 1}`,
				count: scheduled.length
			});
			publishCleanupEvent('cleanup_scheduled', scheduled);
		}
		if (deleted.length > 0) publishCleanupEvent('cleanup_deleted', deleted);
	}

	// ---------------------------------------------------------------------------
	// Matching
	// ---------------------------------------------------------------------------

	private async collectFacts(): Promise<Facts> {
		const [evidence, torrents] = await Promise.all([collectWatchEvidence(), TorrentGuard.load()]);
		return {
			evidence,
			torrents,
			keeps: new Set(
				db
					.select()
					.from(cleanupKeeps)
					.all()
					.map(({ kind, mediaId }) => `${kind}:${mediaId}`)
			),
			now: Date.now()
		};
	}

	private async match(criteria: CleanupCriteria, facts: Facts): Promise<Target[]> {
		const targets =
			criteria.scope === 'movie'
				? await this.matchMovies(criteria, facts)
				: await this.matchSeries(criteria, facts);
		return targets.sort((a, b) => a.title.localeCompare(b.title));
	}

	/**
	 * Whether files fit the rule. All of what they hold has to: a file with two
	 * episodes is not deleted when only one was watched.
	 */
	private fits(
		criteria: CleanupCriteria,
		keys: string[],
		addedAt: number,
		{ evidence, now }: Facts
	): boolean {
		const limit = now - criteria.days * DAY_MS;
		// Added lately: somebody wants it, even if it was watched long ago.
		if (keys.length === 0 || addedAt > limit) return false;
		if (criteria.condition === 'unwatched') {
			return (
				keys.every((key) => !evidence.wasPlayed(key)) && keys.some((key) => evidence.known.has(key))
			);
		}
		return keys.every((key) => {
			const last = evidence.lastPlayedAt(key);
			return evidence.watched.has(key) && last !== null && last <= limit;
		});
	}

	private async matchMovies(criteria: CleanupCriteria, facts: Facts): Promise<Target[]> {
		const rows = db
			.select({
				id: movies.id,
				tmdbId: movies.tmdbId,
				title: movies.title,
				year: movies.year,
				path: movies.path,
				rootPath: rootFolders.path,
				readOnly: rootFolders.readOnly,
				fileId: movieFiles.id,
				relativePath: movieFiles.relativePath,
				size: movieFiles.size,
				dateAdded: movieFiles.dateAdded
			})
			.from(movies)
			.innerJoin(movieFiles, eq(movieFiles.movieId, movies.id))
			.innerJoin(rootFolders, eq(movies.rootFolderId, rootFolders.id))
			.where(criteria.libraryId ? eq(movies.libraryId, criteria.libraryId) : undefined)
			.all();

		const targets: Target[] = [];
		for (const files of groupBy(rows, ({ id }) => id)) {
			const movie = files[0];
			const key = movieKey(movie.tmdbId);
			if (!this.fits(criteria, [key], newestOf(files), facts)) continue;
			targets.push({
				kind: 'movie',
				targetId: movie.id,
				mediaId: movie.id,
				title: withYear(movie.title, movie.year),
				size: sizeOf(files),
				lastPlayedAt: toIso(facts.evidence.lastPlayedAt(key)),
				blocker: await this.findBlocker(
					{
						kept: facts.keeps.has(`movie:${movie.id}`),
						favorites: [key],
						readOnly: Boolean(movie.readOnly),
						continuing: false,
						downloads: { movieId: movie.id },
						paths: files.map((file) => join(movie.rootPath, movie.path, file.relativePath))
					},
					facts
				),
				fileIds: files.map(({ fileId }) => fileId),
				rootPath: movie.rootPath,
				mediaPath: movie.path
			});
		}
		return targets;
	}

	private async matchSeries(criteria: CleanupCriteria, facts: Facts): Promise<Target[]> {
		const rows = db
			.select({
				id: series.id,
				tmdbId: series.tmdbId,
				title: series.title,
				year: series.year,
				status: series.status,
				path: series.path,
				rootPath: rootFolders.path,
				readOnly: rootFolders.readOnly,
				fileId: episodeFiles.id,
				episodeIds: episodeFiles.episodeIds,
				seasonNumber: episodeFiles.seasonNumber,
				relativePath: episodeFiles.relativePath,
				size: episodeFiles.size,
				dateAdded: episodeFiles.dateAdded
			})
			.from(series)
			.innerJoin(episodeFiles, eq(episodeFiles.seriesId, series.id))
			.innerJoin(rootFolders, eq(series.rootFolderId, rootFolders.id))
			.where(criteria.libraryId ? eq(series.libraryId, criteria.libraryId) : undefined)
			.all();
		const episodeById = new Map(
			db
				.select({
					id: episodes.id,
					season: episodes.seasonNumber,
					number: episodes.episodeNumber
				})
				.from(episodes)
				.all()
				.map((episode) => [episode.id, episode])
		);
		const episodesOf = (file: (typeof rows)[number]) =>
			(file.episodeIds ?? []).flatMap((id) => episodeById.get(id) ?? []);
		const keysOf = (file: (typeof rows)[number]) =>
			episodesOf(file).map(({ season, number }) => episodeKey(file.tmdbId, season, number));

		const targets: Target[] = [];
		for (const files of groupBy(rows, ({ id }) => id)) {
			const show = files[0];
			const isWhole = criteria.scope === 'series';
			for (const group of isWhole ? [files] : files.map((file) => [file])) {
				// A file nobody can name the episodes of cannot be judged.
				if (group.some((file) => episodesOf(file).length === 0)) continue;
				const keys = group.flatMap(keysOf);
				if (!this.fits(criteria, keys, newestOf(group), facts)) continue;
				const title = withYear(show.title, show.year);
				const numbers = episodesOf(group[0]).map(({ number }) => number);
				targets.push({
					kind: isWhole ? 'series' : 'episode',
					targetId: isWhole ? show.id : group[0].fileId,
					mediaId: show.id,
					title: isWhole ? title : `${title} ${episodeLabel(group[0].seasonNumber, numbers)}`,
					size: sizeOf(group),
					lastPlayedAt: toIso(
						Math.max(...keys.map((key) => facts.evidence.lastPlayedAt(key) ?? 0)) || null
					),
					blocker: await this.findBlocker(
						{
							kept: facts.keeps.has(`series:${show.id}`),
							favorites: [seriesKey(show.tmdbId), ...keys],
							readOnly: Boolean(show.readOnly),
							// Its next season would never come.
							continuing:
								criteria.action === 'title' &&
								criteria.condition === 'watched' &&
								!/ended|cancel/i.test(show.status ?? ''),
							downloads: {
								seriesId: show.id,
								episodes: isWhole
									? undefined
									: { season: group[0].seasonNumber, ids: group[0].episodeIds ?? [] }
							},
							paths: group.map((file) => join(show.rootPath, show.path, file.relativePath))
						},
						facts
					),
					fileIds: group.map(({ fileId }) => fileId),
					rootPath: show.rootPath,
					mediaPath: show.path
				});
			}
		}
		return targets;
	}

	private async findBlocker(
		target: {
			kept: boolean;
			favorites: string[];
			readOnly: boolean;
			continuing: boolean;
			downloads: Parameters<TorrentGuard['blockerForDownloads']>[0];
			paths: string[];
		},
		{ evidence, torrents }: Facts
	): Promise<CleanupBlocker | null> {
		if (target.kept) return 'kept';
		if (target.favorites.some((key) => evidence.favorites.has(key))) return 'favorite';
		if (target.readOnly) return 'read_only';
		if (target.continuing) return 'continuing';
		const download = torrents.blockerForDownloads(target.downloads);
		if (download) return download;
		for (const path of target.paths) {
			const blocker = await torrents.blockerForFile(path);
			if (blocker) return blocker;
		}
		return null;
	}

	// ---------------------------------------------------------------------------
	// Deleting
	// ---------------------------------------------------------------------------

	private async deleteTarget(target: Target, action: CleanupRule['action']): Promise<void> {
		const { recycleEnabled } = await getFileManagementSettings();
		if (target.kind === 'movie') return this.deleteMovie(target, action, recycleEnabled);

		const files = db
			.select()
			.from(episodeFiles)
			.where(inArray(episodeFiles.id, target.fileIds))
			.all();
		for (const file of files) {
			mustSucceed(await importService.deleteEpisodeFile(file.id, target.mediaId, recycleEnabled));
			await removeCompanions(join(target.rootPath, target.mediaPath, file.relativePath));
			// Not looked for again: it would come back with the next search.
			for (const id of file.episodeIds ?? []) {
				db.update(episodes)
					.set({ monitored: false, lastSearchTime: null })
					.where(and(eq(episodes.id, id), eq(episodes.hasFile, false)))
					.run();
			}
		}
		if (target.kind === 'series') {
			releaseUnmatchedTracking({ kind: 'series', id: target.mediaId });
			await removeEmptiedFolder('series', target);
			if (action === 'title') return forgetEntity({ kind: 'series', id: target.mediaId });
		}
		libraryMediaEvents.emitSeriesUpdated(target.mediaId);
	}

	private async deleteMovie(
		target: Target,
		action: CleanupRule['action'],
		recycleEnabled: boolean
	): Promise<void> {
		for (const fileId of target.fileIds) {
			mustSucceed(await importService.deleteMovieFile(fileId, target.mediaId, recycleEnabled));
		}
		releaseUnmatchedTracking({ kind: 'movie', id: target.mediaId });
		await removeEmptiedFolder('movie', target);
		if (action === 'title') return forgetEntity({ kind: 'movie', id: target.mediaId });
		db.update(movies)
			.set({ hasFile: false, monitored: false, lastSearchTime: null })
			.where(eq(movies.id, target.mediaId))
			.run();
		libraryMediaEvents.emitMovieUpdated(target.mediaId);
	}
}

function groupBy<T>(rows: T[], keyOf: (row: T) => string): T[][] {
	const groups = new Map<string, T[]>();
	for (const row of rows) {
		const group = groups.get(keyOf(row));
		if (group) group.push(row);
		else groups.set(keyOf(row), [row]);
	}
	return [...groups.values()];
}

const sizeOf = (files: { size: number | null }[]) =>
	files.reduce((total, { size }) => total + (size ?? 0), 0);

/** A file without a date counts as new: it is left alone. */
const newestOf = (files: { dateAdded: string | null }[]) =>
	Math.max(...files.map(({ dateAdded }) => (dateAdded ? Date.parse(dateAdded) : Infinity)));

const toIso = (time: number | null) => (time === null ? null : new Date(time).toISOString());

function mustSucceed(result: { success: boolean; error?: string }): void {
	if (!result.success) throw new Error(result.error ?? 'The file could not be deleted');
}

/** The subtitles and artwork next to an episode: files that carry its name. */
async function removeCompanions(videoPath: string): Promise<void> {
	const folder = dirname(videoPath);
	const stem = basename(videoPath, extname(videoPath));
	for (const name of await readdir(folder).catch(() => [])) {
		const isCompanion = name.startsWith(`${stem}.`) || name.startsWith(`${stem}-`);
		if (isCompanion && !isVideoFile(name)) await rm(join(folder, name), { force: true });
	}
}

/** Removes the folder of a title, unless it still has a video nobody told us about. */
async function removeEmptiedFolder(
	kind: Extract<CleanupKind, 'movie' | 'series'>,
	{ rootPath, mediaPath }: Target
): Promise<void> {
	const folder = join(rootPath, mediaPath);
	if (!existsSync(folder)) return;
	const names = await readdir(folder, { recursive: true });
	if (names.some((name) => isVideoFile(name))) return;
	await removeEntityFromDisk({
		kind,
		rootFolderPath: rootPath,
		entityPath: mediaPath,
		relativePaths: []
	});
}

let instance: CleanupService | null = null;

export function getCleanupService(): CleanupService {
	return (instance ??= new CleanupService());
}

/**
 * Takes over the setup of a Radarr or a Sonarr: its root folders, download
 * clients, quality profiles with their custom formats, naming, delay profiles and
 * blocklist, and its titles with their folder, profile and monitoring. The app is only read, and its address and key
 * are not kept.
 */

import { basename, join } from 'node:path';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { db } from '#lib/server/db/index.js';
import { customFormats, movies, scoringProfiles, series } from '#lib/server/db/schema.js';
import { ValidationError } from '#lib/errors/index.js';
import { createChildLogger } from '#lib/logging/index.js';
import { getDownloadClientManager } from '#lib/server/downloadClients/DownloadClientManager.js';
import { getRootFolderService } from '#lib/server/downloadClients/RootFolderService.js';
import { invalidateRootFolderPathCache } from '#lib/server/filesystem/path-guard.js';
import { addMovieToLibrary } from '#lib/server/library/add/add-movie.js';
import { addSeriesToLibrary } from '#lib/server/library/add/add-series.js';
import { libraryJobService } from '#lib/server/library/jobs/LibraryJobService.js';
import { getLibraryEntityService } from '#lib/server/library/LibraryEntityService.js';
import { namingSettingsService } from '#lib/server/library/naming/NamingSettingsService.js';
import { delayProfileService } from '#lib/server/monitoring/specifications/DelaySpecification.js';
import { qualityFilter } from '#lib/server/quality/index.js';
import { invalidateFormatCache } from '#lib/server/scoring/formats/registry.js';
import { pathExists } from '#lib/server/storage/insights/path-exists.js';
import { tmdb } from '#lib/server/tmdb.js';
import { addMovieSchema, addSeriesSchema } from '#lib/validation/schemas.js';
import { ALL_LANGUAGE_OPTIONS } from '#lib/shared/languages.js';
import { pathWithin } from '#lib/shared/path-within.js';
import type {
	ArrConnection,
	ArrImportPreview,
	ArrImportReport,
	ArrImportRequest,
	ArrImportStatus
} from '#lib/shared/arr-import.js';
import {
	ArrClient,
	type ArrEpisode,
	type ArrFormat,
	type ArrMovie,
	type ArrProfile,
	type ArrSeries
} from './ArrClient.js';
import { importBlocklist, type LibraryIds } from './blocklist.js';
import { convertClient, needsSecret } from './clients.js';
import { convertDelays, delayFor, type ConvertedDelay } from './delays.js';
import { convertFormat, type ConvertedFormat, type FormatContext } from './formats.js';
import { importedFiles } from './imported-files.js';
import { convertNaming } from './naming.js';
import { convertProfile } from './profiles.js';
import { keepToSource } from './source-episodes.js';

const logger = createChildLogger({ module: 'ArrImport', logDomain: 'system' });

/** How many titles are looked up on TMDB at the same time. */
const PARALLEL = 4;

const IDLE: ArrImportStatus = {
	running: false,
	app: null,
	done: 0,
	total: 0,
	report: null,
	error: null
};

const sameName = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();
const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Which episodes Sonarr looks for, as adding a show takes it. */
export function monitoringOf(episodes: ArrEpisode[]) {
	const wanted = episodes.filter(({ monitored }) => monitored);
	const isSpecial = ({ seasonNumber }: ArrEpisode) => seasonNumber === 0;
	const specials = episodes.filter(isSpecial);
	const wantedSpecials = wanted.filter(isSpecial);
	const allOrNone = wantedSpecials.length === 0 || wantedSpecials.length === specials.length;
	if (wanted.length === 0) return { monitorType: 'none' as const };
	if (allOrNone && wanted.length - wantedSpecials.length === episodes.length - specials.length) {
		return { monitorType: 'all' as const, monitorSpecials: wantedSpecials.length > 0 };
	}
	return {
		monitorSpecials: wantedSpecials.length > 0,
		monitoredEpisodes: wanted
			.filter(({ episodeNumber }) => episodeNumber > 0)
			.map(({ seasonNumber, episodeNumber }) => ({ seasonNumber, episodeNumber }))
	};
}

const hasFiles = (title: ArrMovie | ArrSeries) =>
	('hasFile' in title && title.hasFile === true) ||
	('statistics' in title && (title.statistics?.episodeFileCount ?? 0) > 0);

interface TargetFolder {
	/** Where the app has it. */
	path: string;
	/** Where Cinephage has it. */
	target: string;
	id: string;
	wantsSubtitles: boolean;
}

export class ArrImportService {
	private status: ArrImportStatus = IDLE;

	getStatus(): ArrImportStatus {
		return this.status;
	}

	async preview(connection: ArrConnection): Promise<ArrImportPreview> {
		const app = await ArrClient.connect(connection);
		const [folders, clients, mappings, profiles, formats, context, titles, naming, delays, blocks] =
			await Promise.all([
				app.rootFolders(),
				app.downloadClients(),
				app.pathMappings(),
				app.profiles(),
				app.formats(),
				this.formatContext(app),
				this.titlesOf(app),
				app.naming(),
				this.delaysOf(app),
				app.blocklist()
			]);
		const existingDelays = await delayProfileService.getProfiles();
		const existingFolders = await getRootFolderService().getFolders();
		const existingClients = await getDownloadClientManager().getClients();
		const existingProfiles = this.profileNames();
		const converted = new Map(formats.map((format) => [format.id, convertFormat(format, context)]));
		const known = this.knownIds(app);
		const libraryIds = this.libraryIds(app, titles);

		return {
			app: app.app,
			version: app.version,
			folders: folders.map(({ path }) => ({
				path,
				titles: titles.filter((title) => pathWithin(path, title.path) !== null).length,
				exists: existingFolders.some((folder) => samePath(folder.path, path))
			})),
			clients: clients.map((client) => {
				const translated = convertClient(client, app.app, mappings);
				return {
					id: client.id,
					name: client.name,
					implementation: client.implementation,
					address: translated ? `${translated.host}:${translated.port}` : '',
					status: !translated
						? ('unsupported' as const)
						: existingClients.some((existing) => isSameClient(existing, translated))
							? ('exists' as const)
							: ('new' as const),
					needsSecret: needsSecret(client)
				};
			}),
			profiles: profiles.map((profile) => {
				const scored = profile.formatItems.filter(({ score }) => score !== 0);
				return {
					id: profile.id,
					name: profile.name,
					titles: titles.filter(({ qualityProfileId }) => qualityProfileId === profile.id).length,
					exists: existingProfiles.some(({ name }) => sameName(name, profile.name)),
					formats: scored.filter(({ format }) => isConverted(converted.get(format))).length,
					skippedFormats: scored.flatMap(({ format, name }) => {
						const result = converted.get(format);
						return result && 'issue' in result ? [{ name, issue: result.issue }] : [];
					})
				};
			}),
			renames: (app.app === 'radarr' ? naming.renameMovies : naming.renameEpisodes) !== false,
			naming: convertNaming(app.app, naming, await namingSettingsService.getConfig()).map(
				({ plan }) => plan
			),
			delays: delays.map(({ id, name, usenetDelay, torrentDelay, issues }) => ({
				id,
				name,
				usenetDelay,
				torrentDelay,
				titles: titles.filter((title) => delayFor(title, delays)?.id === id).length,
				exists: existingDelays.some((existing) => sameName(existing.name, name)),
				issues
			})),
			blocklist: {
				total: blocks.length,
				known: blocks.filter((block) => libraryIds.has(block.movieId ?? block.seriesId)).length
			},
			titles: {
				total: titles.length,
				existing: titles.filter((title) => known.has(this.idOf(title))).length
			}
		};
	}

	/** Checks what can be, then goes on in the background: see `getStatus`. */
	async start(request: ArrImportRequest): Promise<void> {
		if (this.status.running) throw new ValidationError('An import is already running');
		this.status = { ...IDLE, running: true };
		try {
			if (request.titles && !(await tmdb.isConfigured())) {
				throw new ValidationError('Set a TMDB API key first: titles are looked up there');
			}
			const app = await ArrClient.connect(request);
			this.status = { ...this.status, app: app.app };
			void this.run(app, request);
		} catch (error) {
			this.status = IDLE;
			throw error;
		}
	}

	private async run(app: ArrClient, request: ArrImportRequest): Promise<void> {
		const report: ArrImportReport = {
			formats: 0,
			profiles: 0,
			clients: 0,
			folders: 0,
			titles: 0,
			existingTitles: 0,
			naming: 0,
			delays: 0,
			blocked: 0,
			skippedBlocks: 0,
			problems: []
		};
		let error: string | null = null;
		try {
			const profiles = await app.profiles();
			await this.importProfiles(app, profiles, request.profiles, report);
			await this.importClients(app, request.clients, report);
			await this.importNaming(app, request.naming, report);
			const delays = await this.importDelays(app, request.delays, report);
			const { folders, added } = await this.importFolders(app, request.folders, report);
			if (request.titles) {
				await importedFiles.expect(folders.map(({ id }) => id));
				try {
					await this.importTitles(app, profiles, folders, report);
				} finally {
					// Only now: the files are matched to the titles that were just added.
					await importedFiles.match();
				}
			} else {
				for (const id of added) libraryJobService.enqueueRootFolderScan(id);
			}
			// Both go to titles, and those that were just added are there now.
			if (delays.added.size > 0) await this.assignDelays(app, delays);
			if (request.blocklist) {
				const ids = this.libraryIds(app, await this.titlesOf(app));
				const { added, skipped } = importBlocklist(app.app, await app.blocklist(), ids);
				report.blocked = added;
				report.skippedBlocks = skipped;
			}
		} catch (cause) {
			logger.error({ err: cause }, '[ArrImport] The import stopped');
			error = messageOf(cause);
		}
		logger.info(
			{ app: app.app, ...report, problems: report.problems.length },
			'[ArrImport] Import finished'
		);
		this.status = { ...this.status, running: false, report, error };
	}

	// ---------------------------------------------------------------------------
	// Profiles and custom formats
	// ---------------------------------------------------------------------------

	private profileNames() {
		return db
			.select({ id: scoringProfiles.id, name: scoringProfiles.name })
			.from(scoringProfiles)
			.where(eq(scoringProfiles.mediaKind, 'video'))
			.all();
	}

	private async formatContext(app: ArrClient): Promise<FormatContext> {
		const languages = new Map(
			(await app.languages()).flatMap(({ id, name }) => {
				const known = ALL_LANGUAGE_OPTIONS.find((language) => sameName(language.name, name));
				return known ? [[id, known.code] as const] : [];
			})
		);
		return { app: app.app, languages };
	}

	private async importProfiles(
		app: ArrClient,
		profiles: ArrProfile[],
		selected: number[],
		report: ArrImportReport
	): Promise<void> {
		const existing = this.profileNames();
		const wanted = profiles.filter(
			({ id, name }) =>
				selected.includes(id) && !existing.some((profile) => sameName(profile.name, name))
		);
		if (wanted.length === 0) return;

		const scored = new Set(
			wanted.flatMap(({ formatItems }) =>
				formatItems.filter(({ score }) => score !== 0).map(({ format }) => format)
			)
		);
		const formatIds = this.importFormats(
			(await app.formats()).filter(({ id }) => scored.has(id)),
			await this.formatContext(app),
			report
		);
		for (const profile of wanted) {
			db.insert(scoringProfiles)
				.values({ ...convertProfile(profile, formatIds), preventDowngrades: true })
				.run();
			report.profiles += 1;
		}
		qualityFilter.clearProfileCache();
	}

	/** Returns the formats to score with, by the number the app gives them. */
	private importFormats(
		formats: ArrFormat[],
		context: FormatContext,
		report: ArrImportReport
	): Map<number, string> {
		const ids = new Map<number, string>();
		for (const format of formats) {
			const existing = db
				.select({ id: customFormats.id })
				.from(customFormats)
				.where(sql`lower(${customFormats.name}) = ${format.name.trim().toLowerCase()}`)
				.get();
			if (existing) {
				ids.set(format.id, existing.id);
				continue;
			}
			const converted = convertFormat(format, context);
			// Left out whole: the preview said so, with the reason.
			if (!isConverted(converted)) continue;
			const { id } = db
				.insert(customFormats)
				.values({ name: format.name.trim(), conditions: converted.conditions, tags: [] })
				.returning({ id: customFormats.id })
				.get();
			ids.set(format.id, id);
			report.formats += 1;
		}
		invalidateFormatCache();
		return ids;
	}

	// ---------------------------------------------------------------------------
	// Download clients and root folders
	// ---------------------------------------------------------------------------

	private async importClients(
		app: ArrClient,
		selected: ArrImportRequest['clients'],
		report: ArrImportReport
	): Promise<void> {
		if (selected.length === 0) return;
		const manager = getDownloadClientManager();
		const [clients, mappings] = await Promise.all([app.downloadClients(), app.pathMappings()]);
		for (const { id, secret } of selected) {
			const client = clients.find((candidate) => candidate.id === id);
			const input = client && convertClient(client, app.app, mappings, secret);
			if (!input) continue;
			try {
				const existing = (await manager.getClients()).find((other) => isSameClient(other, input));
				if (existing) {
					// The other app brought it: only the category of this one is missing.
					const { movieCategory, tvCategory } = input;
					await manager.updateClient(
						existing.id,
						app.app === 'radarr' ? { movieCategory } : { tvCategory }
					);
				} else {
					await manager.createClient(input);
				}
				report.clients += 1;
			} catch (error) {
				report.problems.push({ name: input.name, reason: messageOf(error) });
			}
		}
	}

	private async importFolders(
		app: ArrClient,
		selected: ArrImportRequest['folders'],
		report: ArrImportReport
	): Promise<{ folders: TargetFolder[]; added: string[] }> {
		const service = getRootFolderService();
		const mediaType = app.app === 'radarr' ? 'movie' : 'tv';
		const titles = await this.titlesOf(app);
		const known = this.knownIds(app);
		const folders: TargetFolder[] = [];
		const added: string[] = [];

		for (const { path } of await app.rootFolders()) {
			const target = selected.find((folder) => folder.path === path)?.target;
			const existing = (await service.getFolders()).find((folder) =>
				samePath(folder.path, target ?? path)
			);
			if (!existing && !target) continue;
			try {
				let id = existing?.id;
				if (existing && existing.mediaType !== mediaType) {
					throw new ValidationError('This folder is already used for another kind of media');
				}
				const here = existing?.path ?? target!;
				const inside = titles.filter((title) => pathWithin(path, title.path) !== null);
				const expected = inside.filter((title) => hasFiles(title) && !known.has(this.idOf(title)));
				if (!(await holdsTitles(here, path, expected))) {
					throw new ValidationError(
						`None of its titles are in ${here}: check the path, and that the disk is mounted`
					);
				}
				if (!id) {
					const isAnime =
						inside.length > 0 &&
						inside.every((title) => 'seriesType' in title && title.seriesType === 'anime');
					const created = await service.createFolder(
						{
							name: basename(target!) || target!,
							path: target!,
							mediaType,
							mediaSubType: isAnime ? 'anime' : 'standard'
						},
						{ scan: false }
					);
					invalidateRootFolderPathCache();
					id = created.folder.id;
					added.push(id);
					report.folders += 1;
				}
				const library = await getLibraryEntityService().resolveOwningLibraryForRootFolder(
					id,
					mediaType
				);
				folders.push({ path, target: here, id, wantsSubtitles: library.defaultWantsSubtitles });
			} catch (error) {
				report.problems.push({ name: target ?? path, reason: messageOf(error) });
			}
		}
		return { folders, added };
	}

	// ---------------------------------------------------------------------------
	// Naming and delay profiles
	// ---------------------------------------------------------------------------

	private async importNaming(
		app: ArrClient,
		selected: ArrImportRequest['naming'],
		report: ArrImportReport
	): Promise<void> {
		if (selected.length === 0) return;
		const converted = convertNaming(
			app.app,
			await app.naming(),
			await namingSettingsService.getConfig()
		).filter(({ plan }) => plan.status === 'new' && selected.includes(plan.key));
		if (converted.length === 0) return;
		await namingSettingsService.updateConfig(
			Object.assign({}, ...converted.map(({ changes }) => changes))
		);
		report.naming = converted.length;
	}

	private async delaysOf(app: ArrClient): Promise<ConvertedDelay[]> {
		const profiles = await app.delayProfiles();
		const isTagged = profiles.some(({ tags }) => tags?.length);
		return convertDelays(app.app, profiles, isTagged ? await app.tags() : []);
	}

	/** Returns the new profiles, by the number the app gives them. */
	private async importDelays(
		app: ArrClient,
		selected: number[],
		report: ArrImportReport
	): Promise<{ all: ConvertedDelay[]; added: Map<number, string> }> {
		const added = new Map<number, string>();
		if (selected.length === 0) return { all: [], added };
		const all = await this.delaysOf(app);
		const existing = await delayProfileService.getProfiles();
		// Here the first profile goes for every title without one: a profile for a
		// few titles must not come first.
		const wanted = all
			.filter(({ id, name }) => {
				return selected.includes(id) && !existing.some((other) => sameName(other.name, name));
			})
			.sort((a, b) => Number(a.tags.length > 0) - Number(b.tags.length > 0));
		let hasGeneral = existing.some(({ enabled }) => enabled);
		for (const delay of wanted) {
			if (delay.tags.length > 0 && !hasGeneral) {
				report.problems.push({
					name: delay.name,
					reason:
						'It is for titles with a tag only, and without a delay profile for the other titles it would go for all of them: import that one too'
				});
				continue;
			}
			const { name, usenetDelay, torrentDelay, preferredProtocol, bypassIfHighestQuality } = delay;
			added.set(
				delay.id,
				await delayProfileService.createProfile({
					name,
					usenetDelay,
					torrentDelay,
					preferredProtocol,
					bypassIfHighestQuality
				})
			);
			hasGeneral = true;
			report.delays += 1;
		}
		return { all, added };
	}

	/** Gives the new profiles to the titles the app uses them for, unless they have one. */
	private async assignDelays(
		app: ArrClient,
		{ all, added }: { all: ConvertedDelay[]; added: Map<number, string> }
	): Promise<void> {
		const titles = await this.titlesOf(app);
		const ids = this.libraryIds(app, titles);
		const table = app.app === 'radarr' ? movies : series;
		for (const [delayId, delayProfileId] of added) {
			const owners = titles.flatMap((title) => {
				const id = ids.get(title.id);
				return id && delayFor(title, all)?.id === delayId ? [id] : [];
			});
			for (let at = 0; at < owners.length; at += 500) {
				db.update(table)
					.set({ delayProfileId })
					.where(and(inArray(table.id, owners.slice(at, at + 500)), isNull(table.delayProfileId)))
					.run();
			}
		}
	}

	// ---------------------------------------------------------------------------
	// Titles
	// ---------------------------------------------------------------------------

	private titlesOf(app: ArrClient): Promise<(ArrMovie | ArrSeries)[]> {
		return app.app === 'radarr' ? app.movies() : app.series();
	}

	/** Movies go by their TMDB id; older versions of Sonarr only know the TVDB one. */
	private idOf(title: ArrMovie | ArrSeries): string {
		if (title.tmdbId) return `tmdb:${title.tmdbId}`;
		return 'tvdbId' in title ? `tvdb:${title.tvdbId}` : '';
	}

	private knownIds(app: ArrClient): Set<string> {
		if (app.app === 'radarr') {
			const rows = db.select({ tmdbId: movies.tmdbId }).from(movies).all();
			return new Set(rows.map(({ tmdbId }) => `tmdb:${tmdbId}`));
		}
		const rows = db.select({ tmdbId: series.tmdbId, tvdbId: series.tvdbId }).from(series).all();
		return new Set(rows.flatMap(({ tmdbId, tvdbId }) => [`tmdb:${tmdbId}`, `tvdb:${tvdbId}`]));
	}

	/** The titles of the app that are in the library, by the number the app gives them. */
	private libraryIds(app: ArrClient, titles: (ArrMovie | ArrSeries)[]): LibraryIds {
		const rows =
			app.app === 'radarr'
				? db.select({ id: movies.id, tmdbId: movies.tmdbId }).from(movies).all()
				: db
						.select({ id: series.id, tmdbId: series.tmdbId, tvdbId: series.tvdbId })
						.from(series)
						.all();
		const ids = new Map<string, string>();
		for (const row of rows) {
			ids.set(`tmdb:${row.tmdbId}`, row.id);
			if ('tvdbId' in row && row.tvdbId) ids.set(`tvdb:${row.tvdbId}`, row.id);
		}
		return new Map(
			titles.flatMap((title) => {
				const tvdbId = 'tvdbId' in title ? title.tvdbId : undefined;
				const id = ids.get(`tmdb:${title.tmdbId}`) ?? ids.get(`tvdb:${tvdbId}`);
				return id ? [[title.id, id] as const] : [];
			})
		);
	}

	private async importTitles(
		app: ArrClient,
		arrProfiles: ArrProfile[],
		folders: TargetFolder[],
		report: ArrImportReport
	): Promise<void> {
		const profiles = this.profileNames();
		const profileIds = new Map(
			arrProfiles.flatMap(({ id, name }) => {
				const profile = profiles.find((candidate) => sameName(candidate.name, name));
				return profile ? [[id, profile.id] as const] : [];
			})
		);
		const known = this.knownIds(app);
		const queue = (await this.titlesOf(app)).flatMap((title) => {
			// The deepest folder: one may hold another.
			const [place] = folders
				.flatMap((folder) => {
					const path = pathWithin(folder.path, title.path);
					return path ? [{ folder, path }] : [];
				})
				.sort((a, b) => a.path.length - b.path.length);
			return place ? [{ title, ...place }] : [];
		});
		this.status = { ...this.status, total: queue.length };

		const work = async () => {
			for (let item = queue.shift(); item; item = queue.shift()) {
				const { title, folder, path } = item;
				try {
					const isKnown = known.has(this.idOf(title));
					// Added without its files, it would be downloaded a second time.
					if (!isKnown && hasFiles(title) && !(await pathExists(join(folder.target, path)))) {
						throw new Error(`Its folder is not at ${join(folder.target, path)}`);
					}
					const added =
						!isKnown &&
						(await this.addTitle(
							app,
							title,
							folder,
							path,
							profileIds.get(title.qualityProfileId),
							report
						));
					if (added) report.titles += 1;
					else report.existingTitles += 1;
				} catch (error) {
					report.problems.push({ name: title.title, reason: messageOf(error) });
				}
				this.status = { ...this.status, done: this.status.done + 1 };
			}
		};
		await Promise.all(Array.from({ length: PARALLEL }, work));
	}

	/** False when it was in the library already. */
	private async addTitle(
		app: ArrClient,
		title: ArrMovie | ArrSeries,
		folder: TargetFolder,
		path: string,
		scoringProfileId: string | undefined,
		report: ArrImportReport
	): Promise<boolean> {
		const common = {
			rootFolderId: folder.id,
			scoringProfileId,
			monitored: title.monitored,
			wantsSubtitles: folder.wantsSubtitles,
			// Radarr and Sonarr have been looking for it: adding it is no reason to start over.
			searchOnAdd: false
		};
		if (app.app === 'radarr') {
			const { tmdbId, minimumAvailability } = title as ArrMovie;
			const availability = addMovieSchema.shape.minimumAvailability.safeParse(minimumAvailability);
			const result = await addMovieToLibrary(
				addMovieSchema.parse({
					...common,
					tmdbId,
					minimumAvailability: availability.success ? availability.data : 'released'
				}),
				{ folder: path }
			);
			return result.outcome === 'added';
		}

		const show = title as ArrSeries;
		const sourceEpisodes = await app.episodes(show.id);
		const result = await addSeriesToLibrary(
			addSeriesSchema.parse({
				...common,
				...monitoringOf(sourceEpisodes),
				tmdbId: show.tmdbId || (await this.findSeries(show.tvdbId)),
				seriesType: show.seriesType,
				seasonFolder: show.seasonFolder,
				monitorNewItems: show.monitorNewItems === 'none' ? 'none' : 'all'
			}),
			// Sonarr numbered the files and the episodes it monitors.
			{ folder: path, fileEpisodes: sourceEpisodes }
		);
		if (result.outcome !== 'added') return false;
		const { unknown, isUnmatched } = keepToSource(result.seriesId, sourceEpisodes, show);
		if (isUnmatched) {
			report.problems.push({
				name: show.title,
				reason:
					'It was added, but none of the episodes Sonarr monitors are listed here under their numbers, so none that have aired are monitored'
			});
		} else if (unknown > 0) {
			report.unknownEpisodes = (report.unknownEpisodes ?? 0) + unknown;
		}
		return true;
	}

	private async findSeries(tvdbId: number | undefined): Promise<number> {
		const known =
			tvdbId &&
			db
				.select({ tmdbId: series.tmdbId })
				.from(series)
				.where(and(eq(series.tvdbId, tvdbId)))
				.get();
		if (known) return known.tmdbId;
		const found = tvdbId ? await tmdb.findByExternalId(String(tvdbId), 'tvdb_id') : null;
		const id = found?.tv_results?.[0]?.id;
		if (!id) throw new Error('TMDB does not know this show');
		return id;
	}
}

const isConverted = (
	format: ConvertedFormat | undefined
): format is Extract<ConvertedFormat, { conditions: unknown }> =>
	format !== undefined && 'conditions' in format;

/** Whether the folder of at least one of these titles is there. True without any title. */
async function holdsTitles(
	target: string,
	path: string,
	titles: (ArrMovie | ArrSeries)[]
): Promise<boolean> {
	for (const title of titles) {
		if (await pathExists(join(target, pathWithin(path, title.path)!))) return true;
	}
	return titles.length === 0;
}

const samePath = (a: string, b: string) => a.replace(/[\\/]+$/, '') === b.replace(/[\\/]+$/, '');

const isSameClient = (
	existing: { implementation: string; host?: string | null; port?: number | null },
	client: { implementation: string; host: string; port: number }
) =>
	existing.implementation === client.implementation &&
	existing.host?.toLowerCase() === client.host.toLowerCase() &&
	existing.port === client.port;

let instance: ArrImportService | null = null;

export function getArrImportService(): ArrImportService {
	return (instance ??= new ArrImportService());
}

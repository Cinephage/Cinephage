import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { ReleaseParser } from '#lib/server/indexers/parser/ReleaseParser.js';
import { yearOfDate } from '#lib/server/library/naming/season-year.js';
import { movieVersionFileName } from '#lib/server/library/naming/version-file-name.js';
import { resolveLocalizedTitlesForFormats } from '#lib/server/library/naming/localization.js';
import {
	releaseToNamingInfo,
	type MediaNamingInfo
} from '#lib/server/library/naming/NamingService.js';

interface NamingBoundary {
	generateMovieFileName(info: MediaNamingInfo): string;
	generateEpisodeFileName(info: MediaNamingInfo): string;
	generateSeasonFolderName(seasonNumber: number, series?: Partial<MediaNamingInfo>): string;
}

export interface MovieVersions {
	/** Resolution of the incoming file. */
	resolution: string | undefined;
	existingFiles: { relativePath: string; quality?: { resolution?: string } | null }[];
}

interface MoviePlanInput {
	rootPath: string;
	mediaPath: string;
	media: {
		title: string;
		originalTitle?: string | null;
		year?: number | null;
		tmdbId: number;
		imdbId?: string | null;
		collectionName?: string | null;
		/** Set for a movie that keeps several resolutions. */
		versions?: MovieVersions;
	};
	sourcePath: string;
	releaseTitle: string;
}

interface EpisodePlanInput {
	rootPath: string;
	mediaPath: string;
	media: {
		title: string;
		originalTitle?: string | null;
		year?: number | null;
		tmdbId?: number | null;
		tvdbId?: number | null;
		imdbId?: string | null;
		seriesType?: string | null;
	};
	seasonNumber: number;
	episodeNumbers: number[];
	episodeTitle?: string;
	absoluteNumber?: number;
	airDate?: string;
	useSeasonFolders: boolean;
	sourcePath: string;
	releaseTitle: string;
}

export interface LibraryDestinationPlan {
	fileName: string;
	relativePath: string;
	finalPath: string;
}

/**
 * Side-effect-free final library destination planner shared by conventional
 * import and debrid materialization. Provider paths supply naming metadata
 * only; the configured root and media path exclusively control placement.
 */
export class LibraryDestinationPlanner {
	private readonly parser = new ReleaseParser();

	constructor(private readonly naming: NamingBoundary) {}

	async planMovie(input: MoviePlanInput): Promise<LibraryDestinationPlan> {
		const parsed = this.parser.parse(input.releaseTitle);
		const localizedTitles = await resolveLocalizedTitlesForFormats('movie', input.media.tmdbId);
		const generated = this.safeSegment(
			this.naming.generateMovieFileName({
				title: input.media.title,
				originalTitle: input.media.originalTitle ?? undefined,
				year: input.media.year ?? undefined,
				tmdbId: input.media.tmdbId,
				imdbId: input.media.imdbId ?? undefined,
				collectionName: input.media.collectionName ?? undefined,
				localizedTitles,
				...releaseToNamingInfo(parsed, input.sourcePath)
			})
		);
		const versions = input.media.versions;
		const fileName = versions
			? movieVersionFileName(
					generated,
					versions.resolution,
					versions.existingFiles,
					join(input.rootPath, input.mediaPath)
				)
			: generated;

		return {
			fileName,
			relativePath: fileName,
			finalPath: this.containedPath(input.rootPath, input.mediaPath, fileName)
		};
	}

	async planEpisode(input: EpisodePlanInput): Promise<LibraryDestinationPlan> {
		const parsed = this.parser.parse(input.releaseTitle);
		const localizedTitles = await resolveLocalizedTitlesForFormats(
			'series',
			input.media.tmdbId ?? undefined
		);
		const episodeInfo: MediaNamingInfo = {
			...releaseToNamingInfo(parsed, input.sourcePath),
			title: input.media.title,
			originalTitle: input.media.originalTitle ?? undefined,
			year: input.media.year ?? undefined,
			tmdbId: input.media.tmdbId ?? undefined,
			tvdbId: input.media.tvdbId ?? undefined,
			imdbId: input.media.imdbId ?? undefined,
			localizedTitles,
			seasonNumber: input.seasonNumber,
			// Planning is pure and has no season row; the episode's own air date is
			// the cheapest source and matches the import path's fallback.
			seasonYear: yearOfDate(input.airDate),
			episodeNumbers: input.episodeNumbers,
			episodeTitle: input.episodeTitle,
			absoluteNumber: input.absoluteNumber,
			airDate: input.airDate,
			isAnime: input.media.seriesType === 'anime',
			isDaily: input.media.seriesType === 'daily'
		};
		const fileName = this.safeSegment(this.naming.generateEpisodeFileName(episodeInfo));
		const relativePath = input.useSeasonFolders
			? join(
					this.safeSegment(this.naming.generateSeasonFolderName(input.seasonNumber, episodeInfo)),
					fileName
				)
			: fileName;

		return {
			fileName,
			relativePath,
			finalPath: this.containedPath(input.rootPath, input.mediaPath, relativePath)
		};
	}

	private safeSegment(value: string): string {
		if (
			!value ||
			value === '.' ||
			value === '..' ||
			basename(value) !== value ||
			value.includes('\\')
		) {
			throw new Error('Generated library name must not contain path components');
		}
		return value;
	}

	private containedPath(rootPath: string, mediaPath: string, relativePath: string): string {
		const root = resolve(rootPath);
		const candidate = resolve(root, mediaPath, relativePath);
		const fromRoot = relative(root, candidate);
		if (fromRoot === '..' || fromRoot.startsWith(`..${sep}`) || isAbsolute(fromRoot)) {
			throw new Error('Resolved library destination is outside the configured library root');
		}
		return candidate;
	}
}

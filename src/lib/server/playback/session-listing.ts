/**
 * Human-readable summaries for the admin "now playing" list: session rows from
 * the playback manager joined with library titles so the settings page can
 * show what is playing instead of opaque file ids.
 */

import { eq, inArray } from 'drizzle-orm';
import { db } from '#lib/server/db/index.js';
import { episodeFiles, episodes, movieFiles, movies, series } from '#lib/server/db/schema.js';
import type { PlaybackSessionInfo } from './manager.js';

export interface PlaybackSessionSummary extends PlaybackSessionInfo {
	title: string;
	subtitle: string | null;
}

interface EpisodeLabel {
	seriesTitle: string;
	seasonNumber: number;
	episodeNumber: number;
	episodeTitle: string | null;
}

function episodeSubtitle(label: EpisodeLabel): string {
	const code = `S${String(label.seasonNumber).padStart(2, '0')}E${String(label.episodeNumber).padStart(2, '0')}`;
	return label.episodeTitle ? `${code} · ${label.episodeTitle}` : code;
}

export async function summarizeSessions(
	sessions: PlaybackSessionInfo[]
): Promise<PlaybackSessionSummary[]> {
	if (sessions.length === 0) return [];
	const movieFileIds = [
		...new Set(sessions.filter((s) => s.kind === 'movie').map((s) => s.fileId))
	];
	const episodeFileIds = [
		...new Set(sessions.filter((s) => s.kind === 'episode').map((s) => s.fileId))
	];

	const movieTitles = new Map<string, string>();
	if (movieFileIds.length > 0) {
		const rows = await db
			.select({ fileId: movieFiles.id, title: movies.title })
			.from(movieFiles)
			.innerJoin(movies, eq(movieFiles.movieId, movies.id))
			.where(inArray(movieFiles.id, movieFileIds))
			.all();
		for (const row of rows) movieTitles.set(row.fileId, row.title);
	}

	const episodeLabels = new Map<string, EpisodeLabel>();
	if (episodeFileIds.length > 0) {
		const files = await db
			.select({
				id: episodeFiles.id,
				episodeIds: episodeFiles.episodeIds
			})
			.from(episodeFiles)
			.where(inArray(episodeFiles.id, episodeFileIds))
			.all();
		const episodeIds = [
			...new Set(files.flatMap((file) => (Array.isArray(file.episodeIds) ? file.episodeIds : [])))
		];
		const labels = new Map<string, EpisodeLabel>();
		if (episodeIds.length > 0) {
			const rows = await db
				.select({
					id: episodes.id,
					seriesTitle: series.title,
					seasonNumber: episodes.seasonNumber,
					episodeNumber: episodes.episodeNumber,
					episodeTitle: episodes.title
				})
				.from(episodes)
				.innerJoin(series, eq(episodes.seriesId, series.id))
				.where(inArray(episodes.id, episodeIds))
				.all();
			for (const row of rows) {
				labels.set(row.id, {
					seriesTitle: row.seriesTitle,
					seasonNumber: row.seasonNumber,
					episodeNumber: row.episodeNumber,
					episodeTitle: row.episodeTitle ?? null
				});
			}
		}
		for (const file of files) {
			const ids = Array.isArray(file.episodeIds) ? file.episodeIds : [];
			const label = ids.map((id) => labels.get(id)).find((entry) => entry !== undefined);
			if (label) episodeLabels.set(file.id, label);
		}
	}

	return sessions.map((session) => {
		if (session.kind === 'movie') {
			const title = movieTitles.get(session.fileId);
			return { ...session, title: title ?? session.fileId, subtitle: null };
		}
		const label = episodeLabels.get(session.fileId);
		return label
			? {
					...session,
					title: label.seriesTitle,
					subtitle: episodeSubtitle(label)
				}
			: { ...session, title: session.fileId, subtitle: null };
	});
}

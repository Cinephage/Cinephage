/**
 * Problems people report on a title: the wrong audio track, subtitles that do
 * not match, a broken file. Whoever watched it knows, an admin can fix it, and
 * this carries one to the other and the answer back.
 */

import { and, count, desc, eq, isNull, ne, type SQL } from 'drizzle-orm';
import { db } from '#lib/server/db/index.js';
import { albums, artists, mediaReports, movies, series, user } from '#lib/server/db/schema.js';
import { NotFoundError, ValidationError } from '#lib/errors/index.js';
import { publishReportEvent } from '#lib/server/notifications/core/app-events.js';
import { getRequestNotificationService } from '#lib/server/requests/RequestNotificationService.js';
import type { MediaReport, MediaReportKind } from '#lib/shared/media-reports.js';

/** More than anyone has to say at once, and an end to filling the admin's list. */
const MAX_OPEN_PER_USER = 30;

export interface NewMediaReport {
	mediaType: MediaReport['mediaType'];
	mediaId: string;
	seasonNumber?: number | null;
	episodeNumber?: number | null;
	kind: MediaReportKind;
	message?: string | null;
}

export class MediaReportService {
	/** Reports of one user, or of everybody when none is given. */
	list(options: { userId?: string; open: boolean; limit?: number }): MediaReport[] {
		return this.select(
			and(
				options.open ? eq(mediaReports.status, 'open') : ne(mediaReports.status, 'open'),
				options.userId ? eq(mediaReports.reportedBy, options.userId) : undefined
			),
			options.limit ?? 200
		);
	}

	countOpen(userId?: string): number {
		return (
			db
				.select({ total: count() })
				.from(mediaReports)
				.where(
					and(
						eq(mediaReports.status, 'open'),
						userId ? eq(mediaReports.reportedBy, userId) : undefined
					)
				)
				.get()?.total ?? 0
		);
	}

	async create(input: NewMediaReport, userId: string): Promise<MediaReport> {
		const target = {
			movieId: input.mediaType === 'movie' ? input.mediaId : null,
			seriesId: input.mediaType === 'series' ? input.mediaId : null,
			albumId: input.mediaType === 'album' ? input.mediaId : null
		};
		if (!this.exists(input.mediaType, input.mediaId)) {
			throw new NotFoundError('Title', input.mediaId);
		}
		// Only a series has episodes, and an episode number says nothing without its season.
		const seasonNumber = target.seriesId ? (input.seasonNumber ?? null) : null;
		const episodeNumber = seasonNumber === null ? null : (input.episodeNumber ?? null);

		const same = db
			.select({ id: mediaReports.id })
			.from(mediaReports)
			.where(
				and(
					eq(mediaReports.status, 'open'),
					eq(mediaReports.reportedBy, userId),
					eq(mediaReports.kind, input.kind),
					equalOrNull(mediaReports.movieId, target.movieId),
					equalOrNull(mediaReports.seriesId, target.seriesId),
					equalOrNull(mediaReports.albumId, target.albumId),
					equalOrNull(mediaReports.seasonNumber, seasonNumber),
					equalOrNull(mediaReports.episodeNumber, episodeNumber)
				)
			)
			.get();
		if (same) throw new ValidationError('You already reported this problem');
		if (this.countOpen(userId) >= MAX_OPEN_PER_USER) {
			throw new ValidationError('You have too many open reports');
		}

		const { id } = db
			.insert(mediaReports)
			.values({
				...target,
				seasonNumber,
				episodeNumber,
				kind: input.kind,
				message: input.message?.trim() || null,
				reportedBy: userId
			})
			.returning({ id: mediaReports.id })
			.get();
		const report = this.get(id)!;

		const feed = getRequestNotificationService();
		const admins = await feed.adminIds();
		await feed.addToFeed(admins, 'report_opened', feedPayload(report, report.message));
		publishReportEvent('report_opened', report, admins);
		return report;
	}

	/** An admin's answer: fixed, or nothing to fix. */
	async close(
		id: string,
		outcome: 'resolved' | 'dismissed',
		answer: string | null | undefined,
		adminId: string
	): Promise<MediaReport> {
		const report = this.get(id);
		if (!report) throw new NotFoundError('Report', id);
		if (report.status !== 'open') throw new ValidationError('This report is already closed');

		db.update(mediaReports)
			.set({
				status: outcome,
				answer: answer?.trim() || null,
				closedBy: adminId,
				closedAt: new Date().toISOString()
			})
			.where(eq(mediaReports.id, id))
			.run();
		const closed = this.get(id)!;

		await getRequestNotificationService().addToFeed(
			[closed.reportedBy],
			outcome === 'resolved' ? 'report_resolved' : 'report_dismissed',
			feedPayload(closed, closed.answer)
		);
		publishReportEvent('report_closed', closed, [closed.reportedBy]);
		return closed;
	}

	/** Takes a report off the list. Its author can, and so can an admin. */
	remove(id: string, userId: string, isAdmin: boolean): void {
		const report = this.get(id);
		// Someone else's report is not theirs to know about either.
		if (!report || (!isAdmin && report.reportedBy !== userId))
			throw new NotFoundError('Report', id);
		db.delete(mediaReports).where(eq(mediaReports.id, id)).run();
	}

	private get(id: string): MediaReport | undefined {
		return this.select(eq(mediaReports.id, id), 1)[0];
	}

	private exists(mediaType: MediaReport['mediaType'], id: string): boolean {
		const table = mediaType === 'movie' ? movies : mediaType === 'series' ? series : albums;
		return Boolean(db.select({ id: table.id }).from(table).where(eq(table.id, id)).get());
	}

	private select(where: SQL | undefined, limit: number): MediaReport[] {
		return db
			.select({
				report: mediaReports,
				movie: { title: movies.title, year: movies.year, posterPath: movies.posterPath },
				series: { title: series.title, year: series.year, posterPath: series.posterPath },
				album: { title: albums.title, year: albums.year },
				artist: artists.name,
				reporter: { name: user.name, username: user.displayUsername }
			})
			.from(mediaReports)
			.innerJoin(user, eq(mediaReports.reportedBy, user.id))
			.leftJoin(movies, eq(mediaReports.movieId, movies.id))
			.leftJoin(series, eq(mediaReports.seriesId, series.id))
			.leftJoin(albums, eq(mediaReports.albumId, albums.id))
			.leftJoin(artists, eq(albums.artistId, artists.id))
			.where(where)
			.orderBy(desc(mediaReports.createdAt))
			.limit(limit)
			.all()
			.map(({ report, movie, series: show, album, artist, reporter }) => ({
				id: report.id,
				mediaType: report.movieId ? 'movie' : report.seriesId ? 'series' : 'album',
				mediaId: (report.movieId ?? report.seriesId ?? report.albumId)!,
				title: movie?.title ?? show?.title ?? `${artist} - ${album?.title}`,
				year: (movie ?? show ?? album)?.year ?? null,
				posterPath: (movie ?? show)?.posterPath ?? null,
				seasonNumber: report.seasonNumber,
				episodeNumber: report.episodeNumber,
				kind: report.kind,
				message: report.message,
				status: report.status,
				answer: report.answer,
				reportedBy: report.reportedBy,
				reportedByName: reporter.name || reporter.username,
				createdAt: report.createdAt,
				closedAt: report.closedAt
			}));
	}
}

function equalOrNull<T>(column: Parameters<typeof isNull>[0], value: T | null): SQL {
	return value === null ? isNull(column) : eq(column as never, value as never);
}

function feedPayload(report: MediaReport, reason: string | null): Record<string, unknown> {
	return { title: report.title, mediaType: report.mediaType, reason };
}

export const mediaReportService = new MediaReportService();

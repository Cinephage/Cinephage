/**
 * Message rendering - the one place that decides what a notification says.
 *
 * Providers are transport only, so all wording, field selection and colour
 * live here: a new event adds one case, a new provider adds none. Bodies are
 * deliberately English (agents post into third-party services, not the app
 * UI); the in-app feed keeps its own localised copy.
 */

import {
	NOTIFICATION_HEALTH_SOURCE_LABELS,
	type NotificationEvent,
	type NotificationPayload
} from './events.js';
import type { RenderedNotification } from './agent.js';

const EVENT_TITLE: Record<NotificationEvent, string> = {
	grab: 'Grabbed',
	import: 'Imported',
	upgrade: 'Upgraded',
	request_pending: 'New request',
	request_approved: 'Request approved',
	request_declined: 'Request declined',
	request_available: 'Request available',
	request_failed: 'Request failed',
	request_expired: 'Request expired',
	report_opened: 'Problem reported',
	report_closed: 'Report answered',
	task_failed: 'Task failed',
	download_failed: 'Download failed',
	health_issue: 'Health issue',
	low_disk_space: 'Low disk space',
	cleanup_scheduled: 'Library cleanup announced',
	cleanup_deleted: 'Library cleanup done',
	test: 'Test notification'
};

/** Discord embed colour per event (decimal RGB). */
const EVENT_COLOR: Record<NotificationEvent, number> = {
	grab: 0x3498db,
	import: 0x57f287,
	upgrade: 0x9b59b6,
	request_pending: 0xf1c40f,
	request_approved: 0x57f287,
	request_declined: 0xed4245,
	request_available: 0x1abc9c,
	request_failed: 0xed4245,
	request_expired: 0x95a5a6,
	report_opened: 0xe67e22,
	report_closed: 0x57f287,
	task_failed: 0xe67e22,
	download_failed: 0xed4245,
	health_issue: 0xe67e22,
	low_disk_space: 0xf1c40f,
	cleanup_scheduled: 0xf1c40f,
	cleanup_deleted: 0x95a5a6,
	test: 0x3498db
};

export function eventLabel(event: NotificationEvent): string {
	return EVENT_TITLE[event] ?? 'Notification';
}

export function eventColor(event: NotificationEvent): number {
	return EVENT_COLOR[event] ?? 0x3498db;
}

function formatEpisodes(payload: NotificationPayload): string | null {
	const episodes = payload.episodes ?? [];
	if (episodes.length === 0) return null;
	if (episodes.length > 6) {
		const first = episodes[0];
		const last = episodes[episodes.length - 1];
		return `S${String(first.seasonNumber).padStart(2, '0')}E${String(first.episodeNumber).padStart(2, '0')} – S${String(last.seasonNumber).padStart(2, '0')}E${String(last.episodeNumber).padStart(2, '0')} (${episodes.length} episodes)`;
	}
	return episodes
		.map(
			(episode) =>
				`S${String(episode.seasonNumber).padStart(2, '0')}E${String(episode.episodeNumber).padStart(2, '0')}${
					episode.title ? ` ${episode.title}` : ''
				}`
		)
		.join(', ');
}

/** Human-readable byte count for disk notifications (binary units). */
export function formatBytes(bytes: number): string {
	if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
	const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB'];
	const exponent = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
	const value = bytes / 1024 ** exponent;
	return `${value >= 100 || exponent === 0 ? Math.round(value) : value.toFixed(1)} ${units[exponent]}`;
}

function mediaSubject(payload: NotificationPayload): string | null {
	const media = payload.media;
	if (!media) return null;
	return media.year ? `${media.title} (${media.year})` : media.title;
}

/**
 * Builds the message one event becomes. `subject` falls back through media,
 * release name and request so a notification is never blank.
 */
export function renderNotification(payload: NotificationPayload): RenderedNotification {
	const subject =
		mediaSubject(payload) ??
		payload.releaseName ??
		payload.task?.name ??
		payload.health?.name ??
		payload.disk?.label ??
		payload.disk?.path ??
		null;
	const heading = eventLabel(payload.event);
	const title =
		payload.event === 'test'
			? 'Cinephage test notification'
			: subject
				? `${heading}: ${subject}`
				: heading;

	const fields: Array<{ name: string; value: string }> = [];
	const media = payload.media;
	if (media) {
		fields.push({
			name: 'Media',
			value: media.year ? `${media.title} (${media.year})` : media.title
		});
	}
	const episodes = formatEpisodes(payload);
	if (episodes) fields.push({ name: 'Episodes', value: episodes });
	if (payload.quality) fields.push({ name: 'Quality', value: payload.quality });
	if (payload.releaseName && payload.releaseName !== subject) {
		fields.push({ name: 'Release', value: payload.releaseName });
	}
	if (payload.indexer) fields.push({ name: 'Indexer', value: payload.indexer });
	if (payload.request?.requestedBy) {
		fields.push({ name: 'Requested by', value: payload.request.requestedBy });
	}
	if (payload.request?.reason) fields.push({ name: 'Reason', value: payload.request.reason });
	if (payload.report) {
		fields.push({ name: 'Problem', value: payload.report.problem });
		if (payload.report.reportedBy) {
			fields.push({ name: 'Reported by', value: payload.report.reportedBy });
		}
	}
	if (payload.task?.error) fields.push({ name: 'Error', value: payload.task.error });
	if (payload.download?.client) {
		fields.push({ name: 'Download client', value: payload.download.client });
	}
	if (payload.download?.error) fields.push({ name: 'Error', value: payload.download.error });
	if (payload.health) {
		fields.push({
			name: NOTIFICATION_HEALTH_SOURCE_LABELS[payload.health.source] ?? 'Integration',
			value: payload.health.name
		});
		if (payload.health.message) fields.push({ name: 'Error', value: payload.health.message });
	}
	if (payload.disk) {
		fields.push({ name: 'Path', value: payload.disk.path });
		fields.push({
			name: 'Free space',
			value: payload.disk.totalBytes
				? `${formatBytes(payload.disk.freeBytes)} of ${formatBytes(payload.disk.totalBytes)}`
				: formatBytes(payload.disk.freeBytes)
		});
		fields.push({ name: 'Threshold', value: formatBytes(payload.disk.thresholdBytes) });
	}

	const lines: string[] = [];
	if (payload.summary) lines.push(payload.summary);
	if (payload.report?.message) lines.push(payload.report.message);
	if (payload.task?.error) lines.push(payload.task.error);
	if (payload.download?.error) lines.push(payload.download.error);
	if (payload.health?.message) lines.push(payload.health.message);
	if (payload.event === 'test') {
		lines.push('This is a test notification from Cinephage. Your agent is configured correctly.');
	}
	if (lines.length === 0) {
		const fallback = fields.find((field) => field.name !== 'Media');
		if (fallback) lines.push(`${fallback.name}: ${fallback.value}`);
		else lines.push('Cinephage event');
	}

	return {
		event: payload.event,
		title,
		body: lines.join('\n'),
		color: eventColor(payload.event),
		imageUrl: payload.media?.posterUrl ?? null,
		url: payload.link ?? null,
		fields,
		timestamp: payload.occurredAt ?? new Date().toISOString()
	};
}

/** The canned message used by "Test" on a connection. */
export function renderTestNotification(): RenderedNotification {
	return renderNotification({ event: 'test', occurredAt: new Date().toISOString() });
}

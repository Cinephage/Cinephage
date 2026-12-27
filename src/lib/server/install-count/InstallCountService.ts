/**
 * Sends the weekly telemetry message, if an administrator agreed.
 *
 * The message carries install metadata, a random installation ID, host/runtime
 * and playback summary, and the service kinds and features in use. Any optional
 * row the administrator cleared is left out and listed in `omitted`.
 */

import { randomUUID } from 'node:crypto';
import { eq, min } from 'drizzle-orm';
import { z } from 'zod';
import { createChildLogger } from '#lib/logging/index.js';
import { db } from '#lib/server/db/index.js';
import { settings, user } from '#lib/server/db/schema.js';
import type { BackgroundService, ServiceStatus } from '#lib/server/services/background-service.js';
import {
	orderOmittedTelemetryFields,
	TELEMETRY_SCHEMA_VERSION,
	type InstallCountStatus,
	type TelemetryOmittableField
} from '#lib/shared/install-count.js';
import { buildTelemetryPayload } from './snapshot.js';

const logger = createChildLogger({ module: 'InstallCount', logDomain: 'system' });

const COUNT_URL = 'https://api.cinephage.net/api/v1/count';

// Two rows, so that a message ending just after a "no" cannot overwrite it.
const ANSWER_KEY = 'install_count_enabled';
const CONSENT_VERSION_KEY = 'install_count_consent_version';
const PROGRESS_KEY = 'install_count_progress';
const ID_KEY = 'install_count_id';
const OMITTED_KEY = 'install_count_omitted';

const TELEMETRY_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const REQUEST_TIMEOUT_MS = 15_000;

const progressSchema = z.object({
	sentWeek: z.string().nullable(),
	sentAt: z.string().nullable(),
	/** Not before this time (epoch ms). */
	nextAt: z.number(),
	/** Reused across retries of the same report; cleared after a 204. */
	pendingReportId: z.string().nullable().default(null)
});
type Progress = z.infer<typeof progressSchema>;

/** Monday 00:00 UTC of the week, as the gateway counts them. */
function weekStart(now: Date): Date {
	const day = new Date(now);
	day.setUTCHours(0, 0, 0, 0);
	day.setUTCDate(day.getUTCDate() - ((day.getUTCDay() + 6) % 7));
	return day;
}

async function readSetting(key: string): Promise<string | null> {
	const row = await db.query.settings.findFirst({ where: eq(settings.key, key) });
	return row?.value ?? null;
}

async function writeSetting(key: string, value: string): Promise<void> {
	await db
		.insert(settings)
		.values({ key, value })
		.onConflictDoUpdate({ target: settings.key, set: { value } });
}

async function deleteSetting(key: string): Promise<void> {
	await db.delete(settings).where(eq(settings.key, key));
}

async function getAnswer(): Promise<boolean | null> {
	const [value, version] = await Promise.all([
		readSetting(ANSWER_KEY),
		readSetting(CONSENT_VERSION_KEY)
	]);
	if (value === null) return null;
	// An answer to an older report shape is not consent to the new one.
	if (version !== String(TELEMETRY_SCHEMA_VERSION)) return null;
	// Anything unexpected counts as a no.
	return value === 'true';
}

async function getProgress(): Promise<Progress> {
	const value = await readSetting(PROGRESS_KEY);
	if (value) {
		try {
			return progressSchema.parse(JSON.parse(value));
		} catch {
			// Unreadable: start over.
		}
	}
	return { sentWeek: null, sentAt: null, nextAt: 0, pendingReportId: null };
}

/** The first account is created when the install is first opened. */
async function getInstalledAt(): Promise<Date | null> {
	const [row] = await db.select({ first: min(user.createdAt) }).from(user);
	const date = row?.first ? new Date(row.first) : null;
	return date && !Number.isNaN(date.getTime()) ? date : null;
}

function readTelemetryId(raw: string | null): string | null {
	if (!raw || !TELEMETRY_ID_PATTERN.test(raw)) return null;
	return raw.toLowerCase();
}

async function getTelemetryId(): Promise<string | null> {
	return readTelemetryId(await readSetting(ID_KEY));
}

async function getOmitted(): Promise<TelemetryOmittableField[]> {
	const raw = await readSetting(OMITTED_KEY);
	if (!raw) return [];
	try {
		const parsed: unknown = JSON.parse(raw);
		if (!Array.isArray(parsed)) return [];
		return orderOmittedTelemetryFields(
			parsed.filter((value): value is string => typeof value === 'string')
		);
	} catch {
		return [];
	}
}

/** Remember which optional rows the administrator wants left out. */
export async function setInstallCountOmitted(omitted: readonly string[]): Promise<void> {
	const ordered = orderOmittedTelemetryFields(omitted);
	if (ordered.length) await writeSetting(OMITTED_KEY, JSON.stringify(ordered));
	else await deleteSetting(OMITTED_KEY);
	// Leaving out the installation ID is the same as not having one.
	if (ordered.includes('install_id')) await deleteSetting(ID_KEY);
}

async function ensureTelemetryId(): Promise<string> {
	const current = await getTelemetryId();
	if (current) return current;
	const id = randomUUID();
	await writeSetting(ID_KEY, id);
	return id;
}

export async function getInstallCountStatus(now = new Date()): Promise<InstallCountStatus> {
	const [enabled, omitted, progress, installedAt] = await Promise.all([
		getAnswer(),
		getOmitted(),
		getProgress(),
		getInstalledAt()
	]);
	// The preview only shows an installation ID when telemetry is on and the
	// administrator has not left it out, since that is the only time one exists.
	const installId =
		enabled === true && !omitted.includes('install_id') ? await ensureTelemetryId() : null;
	const payload = await buildTelemetryPayload({
		now,
		installedAt,
		installId,
		reportId: progress.pendingReportId ?? randomUUID(),
		omitted
	});
	return {
		enabled,
		payload,
		lastSentAt: progress.sentAt
	};
}

export async function setInstallCountEnabled(enabled: boolean): Promise<void> {
	if (!enabled) {
		await writeSetting(ANSWER_KEY, 'false');
		// Withdrawing telemetry also deletes the installation ID.
		await deleteSetting(ID_KEY);
		return;
	}
	await writeSetting(CONSENT_VERSION_KEY, String(TELEMETRY_SCHEMA_VERSION));
	await writeSetting(ANSWER_KEY, 'true');
	if (!(await getOmitted()).includes('install_id')) await ensureTelemetryId();
}

/** Sends the message when it is due. Returns true when the report was accepted. */
export async function sendInstallCountIfDue(now = new Date()): Promise<boolean> {
	if ((await getAnswer()) !== true) return false;

	const progress = await getProgress();
	const monday = weekStart(now);
	const week = monday.toISOString().slice(0, 10);
	if (progress.sentWeek === week || now.getTime() < progress.nextAt) return false;

	const reportId = progress.pendingReportId ?? randomUUID();
	try {
		const [installedAt, omitted] = await Promise.all([getInstalledAt(), getOmitted()]);
		const installId = omitted.includes('install_id') ? null : await ensureTelemetryId();
		const payload = await buildTelemetryPayload({
			now,
			installedAt,
			installId,
			reportId,
			omitted
		});
		const response = await fetch(process.env.CINEPHAGE_COUNT_URL || COUNT_URL, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(payload),
			redirect: 'error',
			signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
		});
		if (response.status !== 204) throw new Error(`HTTP ${response.status}`);
	} catch (error) {
		logger.debug({ err: error }, 'Install not counted, trying again tomorrow');
		await writeSetting(
			PROGRESS_KEY,
			JSON.stringify({
				...progress,
				nextAt: now.getTime() + DAY_MS,
				pendingReportId: reportId
			} satisfies Progress)
		);
		return false;
	}

	// A random moment of next week's first five days, so installs do not all
	// arrive at once and a machine that is off that day still has time.
	const nextAt = monday.getTime() + 7 * DAY_MS + Math.floor(Math.random() * 5 * DAY_MS);
	await writeSetting(
		PROGRESS_KEY,
		JSON.stringify({
			sentWeek: week,
			sentAt: now.toISOString(),
			nextAt,
			pendingReportId: null
		} satisfies Progress)
	);
	return true;
}

class InstallCountService implements BackgroundService {
	readonly name = 'InstallCount';
	private _status: ServiceStatus = 'pending';
	private timer: ReturnType<typeof setTimeout> | null = null;

	get status(): ServiceStatus {
		return this._status;
	}

	start(): void {
		if (this.timer) return;
		this._status = 'ready';
		this.schedule(Math.random() * HOUR_MS);
	}

	async stop(): Promise<void> {
		if (this.timer) clearTimeout(this.timer);
		this.timer = null;
		this._status = 'pending';
	}

	private schedule(delay: number): void {
		this.timer = setTimeout(async () => {
			try {
				await sendInstallCountIfDue();
			} catch (error) {
				logger.debug({ err: error }, 'Install count check failed');
			}
			// Stopped while the check was running.
			if (this.timer) this.schedule(HOUR_MS);
		}, delay);
		this.timer.unref();
	}
}

let instance: InstallCountService | null = null;

export function getInstallCountService(): InstallCountService {
	instance ??= new InstallCountService();
	return instance;
}

/**
 * Sends the weekly telemetry message, if an administrator agreed.
 *
 * The base message carries install and runtime metadata. Optional sections
 * (users, libraries, catalog, features, activity) can each be turned off.
 * Separately, an administrator can turn on a random installation ID so repeat
 * installs can be recognized; when the install is registered with Cinephage
 * Network, the API records which ID belongs to that install.
 */

import { randomUUID } from 'node:crypto';
import { eq, min } from 'drizzle-orm';
import { z } from 'zod';
import { createChildLogger } from '#lib/logging/index.js';
import { db } from '#lib/server/db/index.js';
import { settings, user } from '#lib/server/db/schema.js';
import type { BackgroundService, ServiceStatus } from '#lib/server/services/background-service.js';
import { getCinephageCore } from '#lib/server/cinephage/core/CinephageCore.js';
import { getCinephageSettingsService } from '#lib/server/cinephage/settings/CinephageSettingsService.js';
import {
	TELEMETRY_SCHEMA_VERSION,
	TELEMETRY_SECTIONS,
	type InstallCountStatus,
	type TelemetrySection,
	type TelemetrySections
} from '#lib/shared/install-count.js';
import { InstallCountOptionError, type InstallCountOptionErrorCode } from './errors.js';
import { buildTelemetryPayload } from './snapshot.js';

const logger = createChildLogger({ module: 'InstallCount', logDomain: 'system' });

const COUNT_URL = 'https://api.cinephage.net/api/v1/count';

// Two rows, so that a message ending just after a "no" cannot overwrite it.
const ANSWER_KEY = 'install_count_enabled';
const CONSENT_VERSION_KEY = 'install_count_consent_version';
const PROGRESS_KEY = 'install_count_progress';
const ID_ENABLED_KEY = 'install_count_id_enabled';
const ID_KEY = 'install_count_id';
const SECTION_KEYS: Record<TelemetrySection, string> = {
	users: 'install_count_section_users',
	libraries: 'install_count_section_libraries',
	catalog: 'install_count_section_catalog',
	features: 'install_count_section_features',
	activity: 'install_count_section_activity'
};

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

export type { InstallCountOptionErrorCode };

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

async function readSections(): Promise<TelemetrySections> {
	const entries = await Promise.all(
		TELEMETRY_SECTIONS.map(async (section) => {
			const raw = await readSetting(SECTION_KEYS[section]);
			return [section, raw === null ? true : raw === 'true'] as const;
		})
	);
	return Object.fromEntries(entries) as TelemetrySections;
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

interface TelemetryState {
	/** The random installation ID switch, turned on only after a separate opt-in. */
	idEnabled: boolean;
	/** The stored random ID, present only while idEnabled is true. */
	id: string | null;
}

function readTelemetryId(raw: string | null): string | null {
	if (!raw || !TELEMETRY_ID_PATTERN.test(raw)) return null;
	return raw.toLowerCase();
}

async function getTelemetryState(): Promise<TelemetryState> {
	const [idEnabledRaw, idRaw] = await Promise.all([
		readSetting(ID_ENABLED_KEY),
		readSetting(ID_KEY)
	]);
	const id = readTelemetryId(idRaw);
	return { idEnabled: idEnabledRaw === 'true' && id !== null, id };
}

async function isNetworkRegistered(): Promise<boolean> {
	try {
		const config = await getCinephageSettingsService().getConfig();
		return config.installKey.registered;
	} catch (error) {
		logger.debug({ err: error }, 'Could not read Cinephage Network registration state');
		return false;
	}
}

/**
 * Record the ID against this install's Cinephage Network registration when
 * one exists. Best effort: telemetry still goes out without it, and the next
 * weekly send tries again.
 */
async function recordTelemetryInstallIfRegistered(telemetryId: string): Promise<void> {
	if (!(await isNetworkRegistered())) return;
	try {
		await getCinephageCore().recordTelemetryInstall(telemetryId);
	} catch (error) {
		logger.debug({ err: error }, 'Could not record the telemetry installation ID');
	}
}

async function clearTelemetryInstallIfRegistered(): Promise<void> {
	if (!(await isNetworkRegistered())) return;
	try {
		await getCinephageCore().clearTelemetryInstall();
	} catch (error) {
		logger.debug({ err: error }, 'Could not clear the recorded telemetry installation ID');
	}
}

async function disableTelemetryId(): Promise<void> {
	const telemetry = await getTelemetryState();
	// Delete the ID first: once it is gone no future report can match it.
	await writeSetting(ID_ENABLED_KEY, 'false');
	await deleteSetting(ID_KEY);
	if (telemetry.id) {
		// Best effort cleanup of the API-side record. The deleted ID cannot be
		// sent again, so a failed cleanup has nothing left to match.
		void clearTelemetryInstallIfRegistered();
	}
}

export async function getInstallCountStatus(now = new Date()): Promise<InstallCountStatus> {
	const [enabled, progress, installedAt, telemetry, sections] = await Promise.all([
		getAnswer(),
		getProgress(),
		getInstalledAt(),
		getTelemetryState(),
		readSections()
	]);
	const payload = await buildTelemetryPayload({
		now,
		installedAt,
		installId: telemetry.idEnabled ? telemetry.id : null,
		sections,
		reportId: progress.pendingReportId ?? randomUUID()
	});
	return {
		enabled,
		payload,
		lastSentAt: progress.sentAt,
		idEnabled: telemetry.idEnabled,
		sections
	};
}

export async function setInstallCountEnabled(enabled: boolean): Promise<void> {
	if (!enabled) {
		await writeSetting(ANSWER_KEY, 'false');
		// Withdrawing telemetry also removes the random ID and its API record.
		await disableTelemetryId();
		return;
	}
	await writeSetting(CONSENT_VERSION_KEY, String(TELEMETRY_SCHEMA_VERSION));
	await writeSetting(ANSWER_KEY, 'true');
}

export async function setInstallCountSections(update: Partial<TelemetrySections>): Promise<void> {
	const entries = TELEMETRY_SECTIONS.filter((section) => update[section] !== undefined).map(
		async (section) => {
			await writeSetting(SECTION_KEYS[section], String(update[section]));
		}
	);
	await Promise.all(entries);
}

/**
 * Turn on the installation ID sent with the weekly message. This is a
 * separate opt-in from the main telemetry consent; requires a current yes.
 */
export async function setInstallCountIdEnabled(enabled: boolean): Promise<void> {
	const telemetry = await getTelemetryState();

	if (enabled) {
		if ((await getAnswer()) !== true) {
			throw new InstallCountOptionError(
				'count_not_enabled',
				'Enable telemetry before turning on the installation ID'
			);
		}
		if (telemetry.idEnabled && telemetry.id) return;
		const id = randomUUID();
		await writeSetting(ID_KEY, id);
		await writeSetting(ID_ENABLED_KEY, 'true');
		return;
	}
	await disableTelemetryId();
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
		const [installedAt, telemetry, sections] = await Promise.all([
			getInstalledAt(),
			getTelemetryState(),
			readSections()
		]);
		const payload = await buildTelemetryPayload({
			now,
			installedAt,
			installId: telemetry.idEnabled ? telemetry.id : null,
			sections,
			reportId
		});
		if (telemetry.idEnabled && telemetry.id) {
			await recordTelemetryInstallIfRegistered(telemetry.id);
		}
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

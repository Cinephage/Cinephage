/**
 * Counts this install once a week, if an administrator agreed.
 *
 * The message carries no identifier: the install remembers on its own that it
 * was counted this week, so the gateway only ever adds one to a total.
 */

import { eq, min } from 'drizzle-orm';
import { z } from 'zod';
import { createChildLogger } from '#lib/logging/index.js';
import { db } from '#lib/server/db/index.js';
import { settings, user } from '#lib/server/db/schema.js';
import type { BackgroundService, ServiceStatus } from '#lib/server/services/background-service.js';
import type { InstallCountStatus } from '#lib/shared/install-count.js';
import { buildPayload } from './payload.js';

const logger = createChildLogger({ module: 'InstallCount', logDomain: 'system' });

const COUNT_URL = 'https://api.cinephage.net/api/v1/count';

// Two rows, so that a message ending just after a "no" cannot overwrite it.
const ANSWER_KEY = 'install_count_enabled';
const PROGRESS_KEY = 'install_count_progress';

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const REQUEST_TIMEOUT_MS = 15_000;

const progressSchema = z.object({
	sentWeek: z.string().nullable(),
	sentAt: z.string().nullable(),
	/** Not before this time (epoch ms). */
	nextAt: z.number()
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

async function getAnswer(): Promise<boolean | null> {
	const value = await readSetting(ANSWER_KEY);
	if (value === null) return null;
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
	return { sentWeek: null, sentAt: null, nextAt: 0 };
}

/** The first account is created when the install is first opened. */
async function getInstalledAt(): Promise<Date | null> {
	const [row] = await db.select({ first: min(user.createdAt) }).from(user);
	const date = row?.first ? new Date(row.first) : null;
	return date && !Number.isNaN(date.getTime()) ? date : null;
}

export async function getInstallCountStatus(now = new Date()): Promise<InstallCountStatus> {
	const [enabled, progress, installedAt] = await Promise.all([
		getAnswer(),
		getProgress(),
		getInstalledAt()
	]);
	return { enabled, payload: buildPayload(installedAt, now), lastSentAt: progress.sentAt };
}

export async function setInstallCountEnabled(enabled: boolean): Promise<void> {
	await writeSetting(ANSWER_KEY, String(enabled));
}

/** Sends the message when it is due. Returns true when the install was counted. */
export async function sendInstallCountIfDue(now = new Date()): Promise<boolean> {
	if ((await getAnswer()) !== true) return false;

	const progress = await getProgress();
	const monday = weekStart(now);
	const week = monday.toISOString().slice(0, 10);
	if (progress.sentWeek === week || now.getTime() < progress.nextAt) return false;

	try {
		const response = await fetch(process.env.CINEPHAGE_COUNT_URL || COUNT_URL, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(buildPayload(await getInstalledAt(), now)),
			redirect: 'error',
			signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
		});
		if (response.status !== 204) throw new Error(`HTTP ${response.status}`);
	} catch (error) {
		logger.debug({ err: error }, 'Install not counted, trying again tomorrow');
		await writeSetting(
			PROGRESS_KEY,
			JSON.stringify({ ...progress, nextAt: now.getTime() + DAY_MS } satisfies Progress)
		);
		return false;
	}

	// A random moment of next week's first five days, so installs do not all
	// arrive at once and a machine that is off that day still has time.
	const nextAt = monday.getTime() + 7 * DAY_MS + Math.floor(Math.random() * 5 * DAY_MS);
	await writeSetting(
		PROGRESS_KEY,
		JSON.stringify({ sentWeek: week, sentAt: now.toISOString(), nextAt } satisfies Progress)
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

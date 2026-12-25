import { db } from '#lib/server/db/index.js';
import { settings } from '#lib/server/db/schema.js';
import { eq } from 'drizzle-orm';
import { createChildLogger } from '#lib/logging/index.js';
import { playbackSettingsSchema, type PlaybackSettings } from '#lib/validation/schemas.js';
import { join } from 'node:path';

const logger = createChildLogger({ module: 'PlaybackSettings' });
const SETTINGS_KEY = 'playback';

let cached: PlaybackSettings | null = null;

export async function getPlaybackSettings(): Promise<PlaybackSettings> {
	if (cached) return cached;

	const row = await db.query.settings.findFirst({ where: eq(settings.key, SETTINGS_KEY) });

	if (row?.value) {
		try {
			const parsed = playbackSettingsSchema.parse(JSON.parse(row.value));
			cached = parsed;
			return parsed;
		} catch {
			logger.warn('Failed to parse playback settings, using defaults');
		}
	}

	const defaults = playbackSettingsSchema.parse({});
	cached = defaults;
	return defaults;
}

export async function setPlaybackSettings(data: PlaybackSettings): Promise<PlaybackSettings> {
	await db
		.insert(settings)
		.values({ key: SETTINGS_KEY, value: JSON.stringify(data) })
		.onConflictDoUpdate({ target: settings.key, set: { value: JSON.stringify(data) } });

	cached = data;
	return data;
}

export function invalidatePlaybackSettingsCache(): void {
	cached = null;
}

/** Resolve the directory transcode session folders live under. */
export function resolveTranscodeRoot(playbackSettings: Pick<PlaybackSettings, 'tempDir'>): string {
	const configured = playbackSettings.tempDir.trim();
	if (configured) return configured;
	return join(process.env.DATA_DIR || 'data', 'transcode');
}

/** Resolve the directory embedded subtitles converted for playback are kept in. */
export function resolveEmbeddedSubtitleRoot(): string {
	return join(process.env.DATA_DIR || 'data', 'cache', 'embedded-subtitles');
}

/** Resolve the persistent trickplay sprite/manifest cache directory. */
export function resolveTrickplayRoot(): string {
	return join(process.env.DATA_DIR || 'data', 'trickplay');
}

import { and, asc, eq, inArray } from 'drizzle-orm';
import { db } from '#lib/server/db/index.js';
import {
	albums,
	artists,
	mediaServerSyncedItems,
	musicMixItems,
	musicMixes,
	settings,
	tracks
} from '#lib/server/db/schema.js';
import { randomUUID } from 'node:crypto';
import { createChildLogger } from '#lib/logging/index.js';
import { getMediaBrowserManager } from '#lib/server/notifications/mediabrowser/MediaBrowserManager.js';
import { MediaBrowserClient } from '#lib/server/notifications/mediabrowser/MediaBrowserClient.js';
import {
	DEFAULT_MIX_OPTIONS,
	planDailyMixes,
	planRadio,
	type MixCandidate,
	type MixOptions,
	type MixPlan
} from './generate.js';

const logger = createChildLogger({ module: 'MusicMixService', logDomain: 'system' });

const SETTINGS_KEY = 'music_mixes';
const DAILY = 'daily';
const RADIO = 'radio';

/** The engine options, without the switches that are not part of a generation. */
type MusicMixOptionsForStorage = Omit<MusicMixSettings, 'enabled' | 'deliver'>;

/** The options a listener can change; the engine's limits, not new machinery. */
export interface MusicMixSettings extends MixOptions {
	/** Off stops the scheduled regeneration; existing mixes stay playable. */
	enabled: boolean;
	/** Write the mixes into the media server as playlists. */
	deliver: boolean;
}

export const DEFAULT_MIX_SETTINGS: MusicMixSettings = {
	...DEFAULT_MIX_OPTIONS,
	enabled: true,
	deliver: true
};

export interface MusicMixItemView {
	position: number;
	trackId: string;
	title: string;
	artistName: string;
	albumId: string;
	albumTitle: string;
	bucket: string;
	reasonArtist: string | null;
	reasonGenre: string | null;
}

export interface MusicMixView {
	id: string;
	kind: string;
	name: string;
	subtitle: string | null;
	trackCount: number;
	generatedAt: string;
	playlistId: string | null;
	serverId: string | null;
	items: MusicMixItemView[];
}

export interface MixRunResult {
	mixes: number;
	tracks: number;
	delivered: number;
	errors: string[];
}

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
	const parsed = typeof value === 'number' ? value : Number(value);
	if (!Number.isFinite(parsed)) return fallback;
	return Math.min(max, Math.max(min, Math.round(parsed)));
}

function clampShare(value: unknown, fallback: number): number {
	const parsed = typeof value === 'number' ? value : Number(value);
	if (!Number.isFinite(parsed)) return fallback;
	return Math.min(1, Math.max(0, parsed));
}

/**
 * The stored options, clamped to what the engine can actually honour.
 *
 * Read at use time, never cached: a value written on the mixes page must apply to
 * the next regeneration without a restart, and a corrupt or absent row falls back
 * to today's behaviour instead of switching mixes off.
 */
export function readMixSettings(): MusicMixSettings {
	const row = db
		.select({ value: settings.value })
		.from(settings)
		.where(eq(settings.key, SETTINGS_KEY))
		.get();
	if (!row?.value) return { ...DEFAULT_MIX_SETTINGS };

	// A corrupt blob reads as empty, so every field falls back on its own - one
	// bad key must not switch the whole feature off.
	const parsed = ((): Partial<MusicMixSettings> => {
		try {
			return JSON.parse(row.value) as Partial<MusicMixSettings>;
		} catch {
			return {};
		}
	})();

	return {
		enabled: parsed.enabled ?? DEFAULT_MIX_SETTINGS.enabled,
		deliver: parsed.deliver ?? DEFAULT_MIX_SETTINGS.deliver,
		mixCount: clampInt(parsed.mixCount, DEFAULT_MIX_OPTIONS.mixCount, 1, 12),
		tracksPerMix: clampInt(parsed.tracksPerMix, DEFAULT_MIX_OPTIONS.tracksPerMix, 5, 100),
		familiarShare: clampShare(parsed.familiarShare, DEFAULT_MIX_OPTIONS.familiarShare),
		novelShare: clampShare(parsed.novelShare, DEFAULT_MIX_OPTIONS.novelShare),
		exploreShare: clampShare(parsed.exploreShare, DEFAULT_MIX_OPTIONS.exploreShare),
		maxTracksPerArtist: clampInt(
			parsed.maxTracksPerArtist,
			DEFAULT_MIX_OPTIONS.maxTracksPerArtist,
			1,
			50
		)
	};
}

export function writeMixSettings(patch: Partial<MusicMixSettings>): MusicMixSettings {
	const merged = { ...readMixSettings(), ...patch };
	const row = { ...merged, mixCount: clampInt(merged.mixCount, 6, 1, 12) };
	db.insert(settings)
		.values({ key: SETTINGS_KEY, value: JSON.stringify(row) })
		.onConflictDoUpdate({ target: settings.key, set: { value: JSON.stringify(row) } })
		.run();
	return readMixSettings();
}

/**
 * Every track the media server can actually play, with the listening signal the
 * sync attached to it.
 *
 * The join is the whole filter: a track with no linked server item is not
 * playable from the server, so it cannot be delivered in a mix, and including it
 * would produce a list that silently drops rows when it is written out.
 */
export function loadMixCandidates(): MixCandidate[] {
	const rows = db
		.select({
			trackId: tracks.id,
			title: tracks.title,
			artistId: artists.id,
			artistName: artists.name,
			albumId: albums.id,
			albumTitle: albums.title,
			year: albums.year,
			genres: albums.genres,
			serverItemId: mediaServerSyncedItems.serverItemId,
			playCount: mediaServerSyncedItems.playCount,
			lastPlayedAt: mediaServerSyncedItems.lastPlayedDate
		})
		.from(mediaServerSyncedItems)
		.innerJoin(tracks, eq(mediaServerSyncedItems.trackId, tracks.id))
		.innerJoin(albums, eq(tracks.albumId, albums.id))
		.innerJoin(artists, eq(albums.artistId, artists.id))
		.where(eq(mediaServerSyncedItems.itemType, 'track'))
		.orderBy(asc(tracks.albumId), asc(tracks.position))
		.all();

	// The same track can be on two servers; keep the strongest signal and one
	// item id, because a mix item names exactly one playable item.
	const byTrack = new Map<string, MixCandidate>();
	for (const row of rows) {
		const candidate: MixCandidate = {
			trackId: row.trackId,
			title: row.title,
			artistId: row.artistId,
			artistName: row.artistName,
			albumId: row.albumId,
			albumTitle: row.albumTitle,
			year: row.year ?? null,
			genre: row.genres?.[0]?.toLowerCase() ?? null,
			serverItemId: row.serverItemId,
			playCount: row.playCount ?? 0,
			lastPlayedAt: row.lastPlayedAt ?? null
		};

		const existing = byTrack.get(row.trackId);
		if (!existing) {
			byTrack.set(row.trackId, candidate);
			continue;
		}

		const newer =
			(candidate.lastPlayedAt ?? '') > (existing.lastPlayedAt ?? '') ||
			(candidate.playCount > existing.playCount &&
				(candidate.lastPlayedAt ?? '') >= (existing.lastPlayedAt ?? ''));
		if (newer) byTrack.set(row.trackId, candidate);
	}

	return [...byTrack.values()];
}

async function pickDeliveryServer(): Promise<{
	id: string;
	host: string;
	apiKey: string;
	serverType: 'jellyfin' | 'emby' | 'plex';
} | null> {
	const servers = await getMediaBrowserManager().getEnabledServers();
	const usable = servers.find(
		(server) => server.serverType === 'jellyfin' || server.serverType === 'emby'
	);
	if (!usable) return null;
	return {
		id: usable.id,
		host: usable.host,
		apiKey: usable.apiKey,
		serverType: usable.serverType
	};
}

function upsertMix(
	kind: string,
	plan: MixPlan,
	config: MusicMixOptionsForStorage,
	now: string
): string {
	const existing = db
		.select({ id: musicMixes.id, playlistId: musicMixes.playlistId })
		.from(musicMixes)
		.where(and(eq(musicMixes.kind, kind), eq(musicMixes.name, plan.name)))
		.get();

	const values = {
		kind,
		name: plan.name,
		subtitle: plan.subtitle,
		position: plan.index,
		seedArtistId: plan.seedArtistId,
		seedTrackId: null,
		trackCount: plan.tracks.length,
		config: JSON.stringify(config),
		generatedAt: now,
		updatedAt: now
	};

	if (existing) {
		db.update(musicMixes).set(values).where(eq(musicMixes.id, existing.id)).run();
		return existing.id;
	}

	const id = randomUUID();
	db.insert(musicMixes)
		.values({ id, ...values, createdAt: now })
		.run();
	return id;
}

function replaceMixItems(mixId: string, plan: MixPlan, byTrack: Map<string, MixCandidate>): void {
	db.delete(musicMixItems).where(eq(musicMixItems.mixId, mixId)).run();

	const rows = plan.tracks
		.map((entry, index) => {
			const candidate = byTrack.get(entry.trackId);
			if (!candidate) return null;
			return {
				id: randomUUID(),
				mixId,
				position: index,
				trackId: entry.trackId,
				serverItemId: candidate.serverItemId,
				bucket: entry.bucket,
				reasonArtist: entry.reasonArtist,
				reasonGenre: entry.reasonGenre
			};
		})
		.filter((row): row is NonNullable<typeof row> => row !== null);

	if (rows.length > 0) {
		db.insert(musicMixItems).values(rows).run();
	}
}

/**
 * Build today's mixes and write them to the media server.
 *
 * The generation is deterministic per (day, mix index), so a regeneration on the
 * same day reproduces the same lists - the point of a daily mix is that it is
 * yours for the day, and a "refresh" button that reshuffles every press would be
 * a slot machine instead.
 */
export async function regenerateDailyMixes(options?: { force?: boolean }): Promise<MixRunResult> {
	const config = readMixSettings();
	if (!config.enabled && !options?.force) {
		return { mixes: 0, tracks: 0, delivered: 0, errors: [] };
	}

	const candidates = loadMixCandidates();
	if (candidates.length === 0) {
		return {
			mixes: 0,
			tracks: 0,
			delivered: 0,
			errors: ['No playable tracks: link a media server and sync it first']
		};
	}

	const now = new Date();
	const dayKey = now.toISOString().slice(0, 10);
	const plans = planDailyMixes(candidates, config, dayKey, now);
	const byTrack = new Map(candidates.map((candidate) => [candidate.trackId, candidate]));
	const storedConfig: MusicMixOptionsForStorage = {
		mixCount: config.mixCount,
		tracksPerMix: config.tracksPerMix,
		familiarShare: config.familiarShare,
		novelShare: config.novelShare,
		exploreShare: config.exploreShare,
		maxTracksPerArtist: config.maxTracksPerArtist
	};

	const stamp = now.toISOString();
	const keptIds: string[] = [];
	let delivered = 0;
	const errors: string[] = [];

	for (const plan of plans) {
		const mixId = upsertMix(DAILY, plan, storedConfig, stamp);
		replaceMixItems(mixId, plan, byTrack);
		keptIds.push(mixId);
	}

	// A reduced mixCount must not leave yesterday's extra mixes behind.
	const stale = db
		.select({ id: musicMixes.id, name: musicMixes.name, playlistId: musicMixes.playlistId })
		.from(musicMixes)
		.where(eq(musicMixes.kind, DAILY))
		.all()
		.filter((mix) => !keptIds.includes(mix.id));

	for (const mix of stale) {
		db.delete(musicMixes).where(eq(musicMixes.id, mix.id)).run();
	}

	if (config.deliver) {
		const delivery = await deliverMixes(keptIds);
		delivered = delivery.delivered;
		errors.push(...delivery.errors);
		if (stale.length > 0) await removeStalePlaylists(stale);
	}

	const tracksWritten = plans.reduce((sum, plan) => sum + plan.tracks.length, 0);
	logger.info(
		{
			mixes: plans.length,
			tracks: tracksWritten,
			candidates: candidates.length,
			delivered,
			errors: errors.length
		},
		'[MusicMix] Daily mixes generated'
	);

	return { mixes: plans.length, tracks: tracksWritten, delivered, errors };
}

async function removeStalePlaylists(
	stale: Array<{ name: string; playlistId: string | null }>
): Promise<void> {
	const server = await pickDeliveryServer();
	if (!server) return;
	const client = new MediaBrowserClient(server);
	for (const mix of stale) {
		if (!mix.playlistId) continue;
		try {
			await client.deleteItem(mix.playlistId);
		} catch (error) {
			logger.warn(
				{ mix: mix.name, error: error instanceof Error ? error.message : String(error) },
				'[MusicMix] Could not remove the playlist of a retired mix'
			);
		}
	}
}

/** Write stored mixes into the media server as playlist entries. */
async function deliverMixes(mixIds: string[]): Promise<{ delivered: number; errors: string[] }> {
	const errors: string[] = [];
	if (mixIds.length === 0) return { delivered: 0, errors };

	const server = await pickDeliveryServer();
	if (!server) {
		return { delivered: 0, errors: ['No Jellyfin/Emby server is enabled for playlist delivery'] };
	}

	const client = new MediaBrowserClient(server);
	let delivered = 0;

	for (const mixId of mixIds) {
		const mix = db.select().from(musicMixes).where(eq(musicMixes.id, mixId)).get();
		if (!mix) continue;

		const items = db
			.select({ serverItemId: musicMixItems.serverItemId })
			.from(musicMixItems)
			.where(eq(musicMixItems.mixId, mixId))
			.orderBy(asc(musicMixItems.position))
			.all();

		try {
			const result = await client.setAudioPlaylist(
				mix.name,
				items.map((item) => item.serverItemId),
				mix.playlistId
			);
			db.update(musicMixes)
				.set({ playlistId: result.id, serverId: server.id, updatedAt: new Date().toISOString() })
				.where(eq(musicMixes.id, mixId))
				.run();
			delivered++;
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			errors.push(`${mix.name}: ${message}`);
			logger.warn({ mix: mix.name, error: message }, '[MusicMix] Delivery failed');
		}
	}

	return { delivered, errors };
}

export interface RadioSeed {
	trackId?: string | null;
	albumId?: string | null;
	artistId?: string | null;
}

export interface RadioResult {
	mix: MusicMixView | null;
	delivered: number;
	errors: string[];
}

/**
 * Build (or rebuild) a radio from one seed and deliver it.
 *
 * Seeded radios keep one row per artist name, so pressing the button twice
 * updates the same playlist instead of leaving a trail of stations. The seed is
 * resolved against the same candidate set the daily mixes use: if the media
 * server cannot play it, there is no radio to write.
 */
export async function startRadio(seed: RadioSeed): Promise<RadioResult> {
	const config = readMixSettings();
	const candidates = loadMixCandidates();
	if (candidates.length === 0) {
		return {
			mix: null,
			delivered: 0,
			errors: ['No playable tracks: link a media server and sync it first']
		};
	}

	const now = new Date();
	const seedKey = seed.trackId ?? seed.albumId ?? seed.artistId ?? 'none';
	const plan = planRadio(
		candidates,
		seed,
		config,
		`${seedKey}|${now.toISOString().slice(0, 10)}`,
		now
	);
	if (!plan) {
		return { mix: null, delivered: 0, errors: ['That seed has no playable track in the library'] };
	}

	const byTrack = new Map(candidates.map((candidate) => [candidate.trackId, candidate]));
	const storedConfig: MusicMixOptionsForStorage = {
		mixCount: config.mixCount,
		tracksPerMix: config.tracksPerMix,
		familiarShare: config.familiarShare,
		novelShare: config.novelShare,
		exploreShare: config.exploreShare,
		maxTracksPerArtist: config.maxTracksPerArtist
	};

	const mixId = upsertMix(RADIO, plan, storedConfig, now.toISOString());
	replaceMixItems(mixId, plan, byTrack);

	let delivered = 0;
	const errors: string[] = [];
	if (config.deliver) {
		const result = await deliverMixes([mixId]);
		delivered = result.delivered;
		errors.push(...result.errors);
	}

	logger.info(
		{ seed: seedKey, name: plan.name, tracks: plan.tracks.length, delivered },
		'[MusicMix] Radio built'
	);

	return { mix: listMixes(RADIO).find((mix) => mix.id === mixId) ?? null, delivered, errors };
}

/** Deliver the stored mixes again without rebuilding them. */
export async function deliverStoredMixes(): Promise<{ delivered: number; errors: string[] }> {
	const ids = db
		.select({ id: musicMixes.id })
		.from(musicMixes)
		.where(eq(musicMixes.kind, DAILY))
		.all()
		.map((row) => row.id);
	return deliverMixes(ids);
}

/** The mixes as the page renders them: ordered, with the reason per track. */
export function listMixes(kind: string = DAILY): MusicMixView[] {
	const mixRows = db
		.select()
		.from(musicMixes)
		.where(eq(musicMixes.kind, kind))
		.orderBy(asc(musicMixes.position))
		.all();

	if (mixRows.length === 0) return [];

	const items = db
		.select({
			mixId: musicMixItems.mixId,
			position: musicMixItems.position,
			trackId: musicMixItems.trackId,
			bucket: musicMixItems.bucket,
			reasonArtist: musicMixItems.reasonArtist,
			reasonGenre: musicMixItems.reasonGenre,
			title: tracks.title,
			artistName: artists.name,
			albumId: albums.id,
			albumTitle: albums.title
		})
		.from(musicMixItems)
		.innerJoin(tracks, eq(musicMixItems.trackId, tracks.id))
		.innerJoin(albums, eq(tracks.albumId, albums.id))
		.innerJoin(artists, eq(albums.artistId, artists.id))
		.where(
			inArray(
				musicMixItems.mixId,
				mixRows.map((row) => row.id)
			)
		)
		.orderBy(asc(musicMixItems.position))
		.all();

	const byMix = new Map<string, MusicMixItemView[]>();
	for (const item of items) {
		const bucket = byMix.get(item.mixId) ?? [];
		bucket.push({
			position: item.position,
			trackId: item.trackId,
			title: item.title,
			artistName: item.artistName,
			albumId: item.albumId,
			albumTitle: item.albumTitle,
			bucket: item.bucket,
			reasonArtist: item.reasonArtist,
			reasonGenre: item.reasonGenre
		});
		byMix.set(item.mixId, bucket);
	}

	return mixRows.map((row) => ({
		id: row.id,
		kind: row.kind,
		name: row.name,
		subtitle: row.subtitle,
		trackCount: row.trackCount,
		generatedAt: row.generatedAt,
		playlistId: row.playlistId,
		serverId: row.serverId,
		items: byMix.get(row.id) ?? []
	}));
}

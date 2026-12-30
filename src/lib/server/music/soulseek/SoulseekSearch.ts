/**
 * Soulseek as a source of albums.
 *
 * Indexers answer with *releases*: a title, a size, a download link. Soulseek
 * answers with *file lists from named peers*, so the work here is the inverse
 * of a release search - take what the peers said, decide whether any of them is
 * actually holding this album, and only then present it as a candidate.
 *
 * Two rules shaped by the network, not by taste:
 *
 * - A peer group is this album only when it carries **every** track. A folder
 *   with 9 of 11 tracks is a partial rip, and taking it would import a broken
 *   album while reporting success.
 * - Search is the scarce resource (the network throttles and then bans
 *   silently), so every query is paced and cached; nothing here searches on a
 *   schedule.
 */

import { createHash } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { db } from '#lib/server/db/index.js';
import { albums, artists, tracks } from '#lib/server/db/schema.js';
import { getDownloadClientManager } from '#lib/server/downloadClients/DownloadClientManager.js';
import { SlskdClient } from '#lib/server/downloadClients/slskd/SlskdClient.js';
import type {
	SlskdSearchFile,
	SlskdSearchResponse
} from '#lib/server/downloadClients/slskd/api.js';
import { createChildLogger } from '#lib/logging/index.js';
import {
	calculateTitleSimilarity,
	normalizeTitleForMatch
} from '#lib/server/library/title-matching.js';
import { inSharedScripts, isTelling } from '#lib/utils/shared-scripts.js';
import { gradeMusicRelease, type MusicQualityProfile } from '../parse-release.js';
import { musicProfileService } from '../MusicProfileService.js';
import type { MusicReleaseCandidate } from '../MusicSearchService.js';
import { RateGate } from '../rate-gate.js';

const logger = createChildLogger({ module: 'SoulseekSearch', logDomain: 'system' });

/**
 * Soulseek's own guidance and every cautious client converge on one search per
 * few seconds, and the server's real limit is a *burst* limit, not an interval
 * one: an account that starts more than ~34 searches in ~220 s is banned for
 * about 30 minutes. 7 s between searches stays under it even when a sweep is
 * running flat out, and the window counter below catches the case pacing alone
 * cannot - a queue of searches that all became due at once.
 */
const SEARCH_INTERVAL_MS = 7_000;
const SEARCH_BURST_WINDOW_MS = 220_000;
const SEARCH_BURST_MAX = 25;

/** How long to wait before this search keeps the account inside its burst budget. */
export function burstDelayMs(
	stamps: readonly number[],
	now: number,
	windowMs: number = SEARCH_BURST_WINDOW_MS,
	max: number = SEARCH_BURST_MAX
): number {
	const recent = stamps.filter((stamp) => now - stamp < windowMs).sort((a, b) => a - b);
	// This search makes `recent.length + 1`; enough of the oldest have to fall
	// out of the window that the total lands back at `max`.
	const excess = recent.length + 1 - max;
	if (excess <= 0) return 0;
	const target = recent[excess - 1];
	return Math.max(0, windowMs - (now - target));
}

/**
 * What to ask Soulseek, in the order worth spending the network's scarcest
 * resource on.
 *
 * Soulseek matches whole words and splits names at punctuation, so a title with
 * an apostrophe or a "feat." never matches verbatim - punctuation becomes a
 * space before the query leaves. The ladder exists because one query is not
 * enough for awkward releases: a peer folder may carry the album without the
 * artist, or the song without its album.
 */
export function queryVariants(input: {
	artist: string;
	album?: string | null;
	track?: string | null;
}): string[] {
	const clean = (value: string) => value.replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
	const artist = clean(input.artist);
	const album = input.album ? clean(input.album) : '';
	const track = input.track ? clean(input.track) : '';

	const variants: string[] = [];
	const push = (value: string) => {
		const query = value.trim();
		if (query && !variants.includes(query)) variants.push(query);
	};
	if (artist && album) push(`${artist} ${album}`);
	if (album) push(album);
	if (artist && track) push(`${artist} ${track}`);
	if (album && track) push(`${album} ${track}`);
	return variants;
}
/**
 * How long slskd is told to collect responses. The network keeps answering
 * after the nominal window, and slskd only materialises `responses` once the
 * search has ended - so the wait below is the hard bound, not this number.
 */
const SEARCH_TIMEOUT_MS = 15_000;
/**
 * The ceiling on waiting for the search to end. Measured on the live network:
 * a popular album takes 25-40 s from start to "Completed, TimedOut", and
 * reading the responses before that returns an empty page.
 */
const SEARCH_WAIT_MS = 60_000;
/** A found album is stable for a while; asking again is a wasted quest. */
const RESULT_TTL_MS = 15 * 60_000;

/** Audio the importer can read; anything else in a peer's folder is noise. */
const AUDIO_EXTENSIONS = new Set([
	'flac',
	'mp3',
	'm4a',
	'aac',
	'ogg',
	'opus',
	'wav',
	'wv',
	'ape',
	'aiff',
	'dsf'
]);

/** Below this a file name is a different song, not a sloppy match. */
const TRACK_MATCH_FLOOR = 0.62;

/** A song search returns many peer copies; the list is a choice, not a dump. */
const MAX_TRACK_CANDIDATES = 12;

/** Every rung of the query ladder is a real search; four is the budget. */
const MAX_QUERY_ATTEMPTS = 4;

export interface SoulseekRequest {
	username: string;
	files: Array<{ filename: string; size: number }>;
	/** The peer's folder the files came from, for logs and de-duplication. */
	directory: string;
}

export interface SoulseekSearchResult {
	candidates: MusicReleaseCandidate[];
	/** Where each candidate's files live; the grab path reads this by guid. */
	requests: Map<string, SoulseekRequest>;
}

interface CachedAlbum {
	at: number;
	result: SoulseekSearchResult;
}

/** Strip the release noise a file name carries, so it can meet a track title. */
export function trackNameFromFile(filename: string): string {
	const base = filename.split(/[\\/]/).pop() ?? filename;
	const withoutExtension = base.replace(/\.[a-z0-9]{1,5}$/i, '');
	return (
		withoutExtension
			// "01 - ", "01.", "1 - " and "[01]" all precede the name.
			.replace(/^\s*[[(]?\d{1,3}[)\]]?\s*[-._)]?\s*/, '')
			.replace(/\s*[[(].*?[)\]]\s*$/g, '')
			.trim()
	);
}

function extensionOf(filename: string): string {
	const match = /\.([a-z0-9]{1,5})$/i.exec(filename.trim());
	return match ? match[1].toLowerCase() : '';
}

/** The label the quality ladder understands, from the files themselves. */
function formatLabel(files: SlskdSearchFile[]): string {
	const counts = new Map<string, number>();
	for (const file of files) {
		const ext = extensionOf(file.filename);
		if (!ext) continue;
		counts.set(ext, (counts.get(ext) ?? 0) + 1);
	}
	const [best] = [...counts.entries()].sort((a, b) => b[1] - a[1]);
	return best ? best[0].toUpperCase() : 'AUDIO';
}

const LOSSLESS = new Set(['flac', 'wav', 'wv', 'ape', 'aiff', 'dsf']);

/** A title the existing grader can read: codec plus bitrate, as a release name. */
export function candidateTitle(artist: string, album: string, files: SlskdSearchFile[]): string {
	const ext = formatLabel(files);
	const lossless = LOSSLESS.has(ext.toLowerCase());
	const bitrate = !lossless
		? files.map((file) => file.bitRate ?? 0).filter((value) => value > 0)
		: [];
	const averageBitrate = bitrate.length
		? Math.round(bitrate.reduce((sum, value) => sum + value, 0) / bitrate.length)
		: 0;
	const quality = lossless ? `${ext}` : averageBitrate > 0 ? `${ext} ${averageBitrate}kbps` : ext;
	return `${artist} - ${album} [${quality}]`;
}

/** Deterministic per peer folder, so a grab can name what it saw. */
export function soulseekGuid(username: string, directory: string): string {
	const hash = createHash('sha256').update(`${username}\u0000${directory}`).digest('hex');
	return `slskd-${hash.slice(0, 16)}`;
}

/** The folder a peer's files share, which is what makes them one candidate. */
function directoryOf(file: SlskdSearchFile): string {
	const parts = file.filename.split(/[\\/]/);
	parts.pop();
	return parts.join('/');
}

interface PeerGroup {
	username: string;
	directory: string;
	files: SlskdSearchFile[];
	hasFreeUploadSlot: boolean;
	queueLength: number;
}

/** One group per peer folder: two folders on one peer are two albums. */
export function groupResponses(responses: SlskdSearchResponse[]): PeerGroup[] {
	const groups = new Map<string, PeerGroup>();
	for (const response of responses ?? []) {
		for (const file of response.files ?? []) {
			if (!file?.filename) continue;
			const ext = extensionOf(file.filename);
			if (!AUDIO_EXTENSIONS.has(ext)) continue;
			const directory = directoryOf(file);
			const key = `${response.username}\u0000${directory}`;
			const existing = groups.get(key);
			if (existing) {
				existing.files.push(file);
				continue;
			}
			groups.set(key, {
				username: response.username,
				directory,
				files: [file],
				hasFreeUploadSlot: response.hasFreeUploadSlot !== false,
				queueLength: response.queueLength ?? 0
			});
		}
	}
	return [...groups.values()];
}

interface AlbumTrack {
	title: string;
	discNumber: number | null;
	trackNumber: number | null;
	duration: number | null;
}

export interface GroupMatch {
	/** Files in track order; `null` means no peer file matched that track. */
	files: Array<SlskdSearchFile | null>;
	matched: number;
}

/** 0-1: how surely a file is named after the track. */
function nameScore(filename: string, trackTitle: string): number {
	const [title, fileTitle] = inSharedScripts(trackTitle, trackNameFromFile(filename));
	const wanted = normalizeTitleForMatch(title);
	const name = normalizeTitleForMatch(fileTitle);
	if (!wanted || !name) return 0;
	if (name === wanted) return 1;
	const score = calculateTitleSimilarity(name, wanted);
	return isTelling(wanted) && name.includes(wanted) ? Math.max(score, 0.95) : score;
}

/**
 * Match a peer's files to the album's tracklist, each file to one track.
 *
 * Names win over order: a folder whose files are named for other songs is a
 * different record however many files it has, and a folder that carries the
 * tracks in the wrong order is still this album.
 */
export function matchAlbumFiles(group: PeerGroup, albumTracks: AlbumTrack[]): GroupMatch {
	const files = [...group.files];
	const taken = new Set<number>();
	const result: Array<SlskdSearchFile | null> = [];

	for (const track of albumTracks) {
		let bestIndex = -1;
		let bestScore = 0;
		files.forEach((file, index) => {
			if (taken.has(index)) return;
			let score = nameScore(file.filename, track.title);
			// A duration that disagrees by more than 15 s is a different recording
			// (a live take, a remix) - keep the name match but stop trusting it.
			if (track.duration && file.length && Math.abs(track.duration - file.length) > 15) {
				score *= 0.5;
			}
			if (score > bestScore) {
				bestScore = score;
				bestIndex = index;
			}
		});

		if (bestIndex >= 0 && bestScore >= TRACK_MATCH_FLOOR) {
			taken.add(bestIndex);
			result.push(files[bestIndex]);
		} else {
			result.push(null);
		}
	}

	return { files: result, matched: result.filter(Boolean).length };
}

export interface TrackFileCandidate {
	username: string;
	file: SlskdSearchFile;
	/** 0-1 confidence that this file is the requested song. */
	score: number;
	hasFreeUploadSlot: boolean;
	queueLength: number;
}

/**
 * Score every peer file against one song.
 *
 * Unlike an album, a track needs no folder: each file is its own candidate, so
 * two peers offering the same song are two rows. A name that only partly
 * matches is dropped rather than offered - downloading the wrong song quickly
 * is not a result.
 */
export function rankTrackFiles(
	responses: SlskdSearchResponse[],
	track: { title: string; duration: number | null }
): TrackFileCandidate[] {
	const seen = new Set<string>();
	const candidates: TrackFileCandidate[] = [];
	for (const response of responses ?? []) {
		for (const file of response.files ?? []) {
			if (!file?.filename || file.isLocked) continue;
			if (!AUDIO_EXTENSIONS.has(extensionOf(file.filename))) continue;
			const key = `${response.username}\u0000${file.filename}`;
			if (seen.has(key)) continue;

			let score = nameScore(file.filename, track.title);
			// A different running time is a different recording (live, remix) - the
			// penalty has to land before the floor decides, or a confidently named
			// file with the wrong length still passes.
			if (track.duration && file.length && Math.abs(track.duration - file.length) > 15) {
				score *= 0.5;
			}
			if (score < TRACK_MATCH_FLOOR) continue;

			seen.add(key);
			candidates.push({
				username: response.username,
				file,
				score,
				hasFreeUploadSlot: response.hasFreeUploadSlot !== false,
				queueLength: response.queueLength ?? 0
			});
		}
	}

	return candidates.sort((a, b) => {
		if (b.score !== a.score) return b.score - a.score;
		// Same confidence: the bigger file first (a lossless copy outgrows a
		// transcode, and a stated bitrate of 0 means only "not given"), then the
		// peer with a free slot.
		const size = (b.file.size ?? 0) - (a.file.size ?? 0);
		if (size !== 0) return size;
		return Number(b.hasFreeUploadSlot) - Number(a.hasFreeUploadSlot);
	});
}

export class SoulseekSearchService {
	private readonly gate = new RateGate(SEARCH_INTERVAL_MS);
	private readonly cached = new Map<string, CachedAlbum>();
	/**
	 * What a guid means, kept beside the candidate cache.
	 *
	 * A grab can arrive after the album cache was evicted, and a track grab
	 * (one file, no folder) is never in an album result at all - so the request
	 * behind a guid is registered when the candidate is produced, not looked up
	 * by re-deriving it from an album.
	 */
	private readonly requests = new Map<string, { request: SoulseekRequest; at: number }>();

	/** Starts inside the burst window, for the counter above. */
	private readonly searchStamps: number[] = [];

	/** Wait for both the interval and the burst budget, then record the start. */
	private async pace(): Promise<void> {
		const now = Date.now();
		const recent = this.searchStamps.filter((stamp) => now - stamp < SEARCH_BURST_WINDOW_MS);
		this.searchStamps.length = 0;
		this.searchStamps.push(...recent);

		const delay = burstDelayMs(this.searchStamps, now);
		if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
		await this.gate.wait();
		this.searchStamps.push(Date.now());
	}

	/** The enabled slskd client, if the user configured one. */
	private async client(): Promise<SlskdClient | null> {
		const resolved = await getDownloadClientManager().getClientForProtocol('soulseek');
		if (!resolved) return null;
		return resolved.instance instanceof SlskdClient ? resolved.instance : null;
	}

	private register(guid: string, request: SoulseekRequest): void {
		this.requests.set(guid, { request, at: Date.now() });
	}

	private pruneRequests(): void {
		const cutoff = Date.now() - RESULT_TTL_MS;
		for (const [guid, entry] of this.requests) {
			if (entry.at < cutoff) this.requests.delete(guid);
		}
		for (const [id, entry] of this.cached) {
			if (entry.at < cutoff) this.cached.delete(id);
		}
	}

	/**
	 * Find peers holding this album.
	 *
	 * Returns an empty result - not an error - when no slskd client is
	 * configured: "Soulseek is not set up" is a normal state for an install,
	 * and the caller merges whatever it got.
	 */
	async searchForAlbum(
		albumId: string,
		profile?: MusicQualityProfile
	): Promise<SoulseekSearchResult> {
		const cached = this.cached.get(albumId);
		if (cached && Date.now() - cached.at < RESULT_TTL_MS) {
			return cached.result;
		}

		const client = await this.client();
		if (!client) return { candidates: [], requests: new Map() };

		const row = db
			.select({ title: albums.title, artist: artists.name })
			.from(albums)
			.innerJoin(artists, eq(albums.artistId, artists.id))
			.where(eq(albums.id, albumId))
			.get();
		if (!row) return { candidates: [], requests: new Map() };

		const albumTracks = db
			.select({
				title: tracks.title,
				discNumber: tracks.discNumber,
				trackNumber: tracks.trackNumber,
				duration: tracks.duration
			})
			.from(tracks)
			.where(eq(tracks.albumId, albumId))
			.all();
		if (albumTracks.length === 0) return { candidates: [], requests: new Map() };

		const quality = profile ?? musicProfileService.resolveForAlbum(albumId);
		const responses = await this.searchUntilUsable(
			client,
			queryVariants({ artist: row.artist, album: row.title }),
			(candidateResponses) =>
				groupResponses(candidateResponses).some(
					(group) => matchAlbumFiles(group, albumTracks).matched === albumTracks.length
				)
		);
		const result = this.buildCandidates(albumId, row, albumTracks, responses, quality);

		this.pruneRequests();
		this.cached.set(albumId, { at: Date.now(), result });
		return result;
	}

	/**
	 * The files behind a candidate guid.
	 *
	 * A track candidate is one file from one peer, so it has no album folder to
	 * re-derive it from - the registry is the only route back. When a hint is
	 * given and the registry has forgotten (a restart), the search is re-run
	 * once rather than failing a grab the user just clicked.
	 */
	async resolveRequest(
		guid: string,
		hint: { albumId?: string; trackId?: string } = {}
	): Promise<SoulseekRequest | null> {
		this.pruneRequests();
		const registered = this.requests.get(guid)?.request;
		if (registered) return registered;

		const fresh = hint.trackId
			? await this.searchForTrack(hint.trackId)
			: hint.albumId
				? await (async () => {
						this.cached.delete(hint.albumId!);
						return this.searchForAlbum(hint.albumId!);
					})()
				: null;
		return fresh?.requests.get(guid) ?? null;
	}

	/** One paced, bounded search; slskd owns the timeout, this owns the wait. */
	private async runSearch(client: SlskdClient, text: string): Promise<SlskdSearchResponse[]> {
		await this.pace();
		const api = client.searchApi;
		const started = await api.startSearch(text, { searchTimeout: SEARCH_TIMEOUT_MS });
		const deadline = Date.now() + SEARCH_WAIT_MS;
		while (Date.now() < deadline) {
			const state = await api.getSearch(started.id);
			if (state.isComplete || state.state.toLowerCase().includes('completed')) break;
			await new Promise((resolve) => setTimeout(resolve, 1_000));
		}

		// Reading before the search ends returns an empty page even when peers
		// have already answered, so this is the only correct moment to read.
		const responses = await api.getSearchResponses(started.id);
		// The search itself is not a handle anything follows; leaving it behind
		// only grows slskd's list.
		await api.deleteSearch(started.id).catch(() => undefined);
		logger.info(
			{
				search: text,
				peers: responses.length,
				files: responses.reduce((n, r) => n + (r.files?.length ?? 0), 0)
			},
			'[Soulseek] search completed'
		);
		return responses;
	}

	/**
	 * Walk the query ladder until one query actually produces something usable.
	 *
	 * "Usable" is decided by the caller, because it differs: an album needs a
	 * peer folder with every track, a song needs one matching file. Every rung
	 * costs a real network search, so the ladder is bounded and stops early.
	 */
	private async searchUntilUsable(
		client: SlskdClient,
		variants: string[],
		usable: (responses: SlskdSearchResponse[]) => boolean
	): Promise<SlskdSearchResponse[]> {
		let responses: SlskdSearchResponse[] = [];
		for (const variant of variants.slice(0, MAX_QUERY_ATTEMPTS)) {
			responses = await this.runSearch(client, variant);
			if (usable(responses)) {
				logger.info({ query: variant }, '[Soulseek] query answered');
				return responses;
			}
		}
		return responses;
	}

	private buildCandidates(
		albumId: string,
		album: { title: string; artist: string },
		albumTracks: AlbumTrack[],
		responses: SlskdSearchResponse[],
		profile: MusicQualityProfile
	): SoulseekSearchResult {
		const candidates: MusicReleaseCandidate[] = [];
		const requests = new Map<string, SoulseekRequest>();

		for (const group of groupResponses(responses)) {
			const match = matchAlbumFiles(group, albumTracks);
			// Every track or nothing: a partial peer folder imports as a broken album.
			if (match.matched !== albumTracks.length) continue;

			const files = match.files.filter((file): file is SlskdSearchFile => file !== null);
			const title = candidateTitle(album.artist, album.title, files);
			const size = files.reduce((sum, file) => sum + (file.size ?? 0), 0);
			const grade = gradeMusicRelease(profile, { title, size, protocol: 'soulseek' });
			const guid = soulseekGuid(group.username, group.directory);

			if (!requests.has(guid)) {
				const request: SoulseekRequest = {
					username: group.username,
					files: files.map((file) => ({ filename: file.filename, size: file.size })),
					directory: group.directory
				};
				requests.set(guid, request);
				this.register(guid, request);
			}

			candidates.push(
				buildCandidate({
					title,
					guid,
					peer: group.username,
					size,
					// A free slot and a short queue are the only availability signals the
					// network gives; they break quality ties, they never win on their own.
					seeders: group.hasFreeUploadSlot ? 1 : 0,
					queueLength: group.queueLength,
					grade
				})
			);
		}

		logger.info(
			{ albumId, album: album.title, candidates: candidates.length },
			'[Soulseek] album candidates'
		);
		return { candidates, requests };
	}

	/**
	 * Find peers holding one song.
	 *
	 * This is the reason Soulseek is worth having at all: a tracker's smallest
	 * unit is a release, so filling one missing song means re-grabbing an album.
	 * Here a candidate is a single file from a single peer, and a grab is a batch
	 * of one.
	 *
	 * Peers come and go, so the list asks the network each time. A grab names one
	 * file of that list: with `reuse` it gets the answer the list was made from.
	 */
	async searchForTrack(
		trackId: string,
		profile?: MusicQualityProfile,
		options: { reuse?: boolean } = {}
	): Promise<SoulseekSearchResult> {
		const cached = options.reuse ? this.cached.get(trackId) : undefined;
		if (cached && Date.now() - cached.at < RESULT_TTL_MS) return cached.result;

		const client = await this.client();
		if (!client) return { candidates: [], requests: new Map() };

		const row = db
			.select({
				title: tracks.title,
				duration: tracks.duration,
				albumTitle: albums.title,
				albumId: albums.id,
				artist: artists.name
			})
			.from(tracks)
			.innerJoin(albums, eq(tracks.albumId, albums.id))
			.innerJoin(artists, eq(albums.artistId, artists.id))
			.where(eq(tracks.id, trackId))
			.get();
		if (!row) return { candidates: [], requests: new Map() };

		const quality = profile ?? musicProfileService.resolveForAlbum(row.albumId);
		const responses = await this.searchUntilUsable(
			client,
			queryVariants({ artist: row.artist, album: row.albumTitle, track: row.title }),
			(candidateResponses) => rankTrackFiles(candidateResponses, row).length > 0
		);

		const candidates: MusicReleaseCandidate[] = [];
		const requests = new Map<string, SoulseekRequest>();
		for (const entry of rankTrackFiles(responses, row).slice(0, MAX_TRACK_CANDIDATES)) {
			const title = candidateTitle(row.artist, row.title, [entry.file]);
			const size = entry.file.size ?? 0;
			const grade = gradeMusicRelease(quality, { title, size, protocol: 'soulseek' });
			const guid = soulseekGuid(entry.username, entry.file.filename);

			const request: SoulseekRequest = {
				username: entry.username,
				files: [{ filename: entry.file.filename, size }],
				directory: directoryOf(entry.file)
			};
			requests.set(guid, request);
			this.register(guid, request);

			candidates.push({
				...buildCandidate({
					title,
					guid,
					peer: entry.username,
					size,
					seeders: entry.hasFreeUploadSlot ? 1 : 0,
					queueLength: entry.queueLength,
					grade
				}),
				peerFile: entry.file.filename.split(/[\\/]/).filter(Boolean).slice(-2).join('/')
			});
		}

		logger.info(
			{ trackId, track: row.title, candidates: candidates.length },
			'[Soulseek] track candidates'
		);
		const result = { candidates, requests };
		this.pruneRequests();
		this.cached.set(trackId, { at: Date.now(), result });
		return result;
	}
}

/**
 * One candidate row, built the same way for an album folder and for a single
 * file - the only difference between the two is how many files the request
 * carries.
 */
function buildCandidate(args: {
	title: string;
	guid: string;
	peer: string;
	size: number;
	seeders: number;
	queueLength: number;
	grade: ReturnType<typeof gradeMusicRelease>;
}): MusicReleaseCandidate {
	const { grade } = args;
	return {
		title: args.title,
		guid: args.guid,
		indexerId: null,
		indexerName: `slskd · ${args.peer}`,
		protocol: 'soulseek',
		size: args.size,
		seeders: args.seeders,
		leechers: args.queueLength,
		categories: [],
		downloadUrl: null,
		magnetUrl: null,
		infoHash: null,
		// Soulseek has no publish date of its own - a result is "found now", not
		// aged like an indexer's NZB/torrent, so the age column reads as fresh.
		publishDate: new Date(),
		isAudioCategory: true,
		relevance: 1,
		format: grade.parsed.format,
		bitDepth: grade.parsed.bitDepth,
		bitrateKbps: grade.parsed.bitrateKbps,
		sampleRateKhz: grade.parsed.sampleRateKhz,
		score: grade.score,
		accepted: grade.accepted,
		tierIndex: grade.tierIndex,
		tierLabel: grade.tierLabel,
		reasons: grade.reasons
	};
}

export const soulseekSearchService = new SoulseekSearchService();

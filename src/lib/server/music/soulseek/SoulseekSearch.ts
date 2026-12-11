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
import { gradeMusicRelease, type MusicQualityProfile } from '../parse-release.js';
import { musicProfileService } from '../MusicProfileService.js';
import type { MusicReleaseCandidate } from '../MusicSearchService.js';
import { RateGate } from '../rate-gate.js';

const logger = createChildLogger({ module: 'SoulseekSearch', logDomain: 'system' });

/**
 * Soulseek's own guidance and every cautious client converge on one search per
 * few seconds: the server drops clients that search in bursts, and a dropped
 * client looks exactly like a broken one.
 */
const SEARCH_INTERVAL_MS = 5_000;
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
	const hash = createHash('sha1').update(`${username}\u0000${directory}`).digest('hex');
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
		const wanted = normalizeTitleForMatch(track.title);
		let bestIndex = -1;
		let bestScore = 0;
		files.forEach((file, index) => {
			if (taken.has(index)) return;
			const name = normalizeTitleForMatch(trackNameFromFile(file.filename));
			if (!name) return;
			let score = name === wanted ? 1 : calculateTitleSimilarity(name, wanted);
			if (name.length >= 3 && wanted.length >= 3 && name.includes(wanted)) {
				score = Math.max(score, 0.95);
			}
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

export class SoulseekSearchService {
	private readonly gate = new RateGate(SEARCH_INTERVAL_MS);
	private readonly cached = new Map<string, CachedAlbum>();

	/** The enabled slskd client, if the user configured one. */
	private async client(): Promise<SlskdClient | null> {
		const resolved = await getDownloadClientManager().getClientForProtocol('soulseek');
		if (!resolved) return null;
		return resolved.instance instanceof SlskdClient ? resolved.instance : null;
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

		const ladder = profile ?? musicProfileService.resolveForAlbum(albumId);
		const responses = await this.runSearch(client, `${row.artist} ${row.title}`);
		const result = this.buildCandidates(albumId, row, albumTracks, responses, ladder);

		this.cached.set(albumId, { at: Date.now(), result });
		return result;
	}

	/**
	 * The files behind a candidate guid.
	 *
	 * The map lives in memory, so a grab that arrives after a restart re-runs the
	 * search once instead of failing: the peer is still there, and asking again
	 * is cheaper than a queue row nobody can satisfy.
	 */
	async resolveRequest(guid: string, albumId: string): Promise<SoulseekRequest | null> {
		const cached = this.cached.get(albumId);
		const known = cached?.result.requests.get(guid);
		if (known) return known;
		this.cached.delete(albumId);
		const fresh = await this.searchForAlbum(albumId);
		return fresh.requests.get(guid) ?? null;
	}

	/** One paced, bounded search; slskd owns the timeout, this owns the wait. */
	private async runSearch(client: SlskdClient, text: string): Promise<SlskdSearchResponse[]> {
		await this.gate.wait();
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
				requests.set(guid, {
					username: group.username,
					files: files.map((file) => ({ filename: file.filename, size: file.size })),
					directory: group.directory
				});
			}

			candidates.push({
				title,
				guid,
				indexerId: null,
				indexerName: `slskd · ${group.username}`,
				protocol: 'soulseek',
				size,
				// A free slot and a short queue are the only availability signals the
				// network gives; they break quality ties, they never win on their own.
				seeders: group.hasFreeUploadSlot ? 1 : 0,
				leechers: group.queueLength,
				categories: [],
				downloadUrl: null,
				magnetUrl: null,
				infoHash: null,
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
			});
		}

		logger.info(
			{ albumId, album: album.title, candidates: candidates.length },
			'[Soulseek] album candidates'
		);
		return { candidates, requests };
	}
}

export const soulseekSearchService = new SoulseekSearchService();

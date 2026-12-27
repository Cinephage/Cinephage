/**
 * A stand-in for the aria2 JSON-RPC endpoint. The answer shapes and error
 * texts were captured from a running aria2 1.37.0.
 */

export type Aria2Entry = Record<string, unknown> & { gid: string; status: string };

export const ARIA2_HASH = 'e8a17aea5cfa8943c2e5849d5b600886770b07da';

const ANNOUNCE = [['http://tracker.example/announce']];

function file(path: string, length: number, completed: number) {
	return {
		completedLength: String(completed),
		index: '1',
		length: String(length),
		path,
		selected: 'true',
		uris: []
	};
}

/** A multi-file torrent. Finished and still seeding unless overridden. */
export function torrentEntry(
	overrides: Partial<Aria2Entry> = {},
	{ name = 'Example.Show.S01.1080p.WEB-GROUP', dir = '/downloads', done = 900000 } = {}
): Aria2Entry {
	return {
		bittorrent: { announceList: ANNOUNCE, info: { name }, mode: 'multi' },
		completedLength: String(done),
		connections: '0',
		dir,
		downloadSpeed: '0',
		files: ['Example.Show.S01E01.mkv', 'Example.Show.S01E02.mkv'].map((episode) =>
			file(`${dir}/${name}/${episode}`, 450000, done / 2)
		),
		gid: 'b4d707e1897b303b',
		infoHash: ARIA2_HASH,
		numSeeders: '0',
		seeder: done === 900000 ? 'true' : 'false',
		status: 'active',
		totalLength: '900000',
		uploadLength: '0',
		uploadSpeed: '0',
		...overrides
	};
}

/** The first download of a magnet: it only fetches the torrent's metadata. */
export function metadataEntry(overrides: Partial<Aria2Entry> = {}): Aria2Entry {
	return {
		bittorrent: { announceList: ANNOUNCE },
		completedLength: '0',
		connections: '1',
		dir: '/downloads',
		downloadSpeed: '0',
		files: [file(`[METADATA]${ARIA2_HASH}`, 0, 0)],
		gid: '7da68c3dc0233d7b',
		infoHash: ARIA2_HASH,
		numSeeders: '0',
		seeder: 'false',
		status: 'active',
		totalLength: '0',
		uploadLength: '0',
		uploadSpeed: '0',
		...overrides
	};
}

/** The metadata download once the real one has started. */
export function finishedMetadataEntry(followedBy: string): Aria2Entry {
	return metadataEntry({
		completedLength: '298',
		errorCode: '0',
		errorMessage: '',
		files: [file(`[METADATA]${ARIA2_HASH}`, 298, 298)],
		followedBy: [followedBy],
		seeder: undefined,
		status: 'complete',
		totalLength: '298'
	});
}

/** What a second add of a torrent aria2 already has leaves behind. */
export function duplicateAddEntry(): Aria2Entry {
	return {
		completedLength: '0',
		dir: '/downloads',
		errorCode: '12',
		errorMessage: `InfoHash ${ARIA2_HASH} is already registered.`,
		files: [],
		gid: 'f5e582e5717f50f6',
		infoHash: ARIA2_HASH,
		status: 'error',
		totalLength: '0'
	};
}

export function httpEntry(overrides: Partial<Aria2Entry> = {}): Aria2Entry {
	return {
		completedLength: '42',
		dir: '/downloads',
		errorCode: '0',
		files: [file('/downloads/plain-file.bin', 42, 42)],
		gid: '99d5f070cfaa66a3',
		status: 'complete',
		totalLength: '42',
		...overrides
	};
}

const LIVE = ['active', 'waiting', 'paused'];
const LISTS: Record<string, string[]> = {
	'aria2.tellActive': ['active'],
	'aria2.tellWaiting': ['waiting', 'paused'],
	'aria2.tellStopped': ['complete', 'error', 'removed']
};

/**
 * Serves the entries and applies remove, pause and unpause to them. Like
 * aria2, it answers only with the keys a caller asks for. With a silent
 * tracker, aria2.remove is taken but the download stays "active" until it
 * is forced.
 */
export function fakeAria2(entries: Aria2Entry[], { silentTracker = false } = {}) {
	const calls: { method: string; gid?: string }[] = [];
	const state = entries.map((entry) => ({ ...entry }));

	const pick = (entry: Aria2Entry, keys?: string[]) =>
		keys ? Object.fromEntries(Object.entries(entry).filter(([key]) => keys.includes(key))) : entry;
	const answer = (result: unknown) => Response.json({ id: '1', jsonrpc: '2.0', result });
	const refuse = (message: string) =>
		Response.json(
			{ id: '1', jsonrpc: '2.0', error: { code: 1, message } },
			{ status: 400, statusText: 'Bad Request' }
		);

	const fetch = async (_url: unknown, init?: RequestInit): Promise<Response> => {
		const { method, params } = JSON.parse(String(init?.body)) as {
			method: string;
			params: unknown[];
		};
		const args = String(params[0]).startsWith('token:') ? params.slice(1) : params;

		const listed = LISTS[method];
		if (listed) {
			const keys = args.at(-1) as string[] | undefined;
			return answer(
				state.filter((e) => listed.includes(e.status)).map((entry) => pick(entry, keys))
			);
		}
		if (method === 'aria2.addTorrent' || method === 'aria2.addUri') {
			calls.push({ method });
			return answer('0000000000000add');
		}

		const gid = String(args[0]);
		calls.push({ method, gid });
		const index = state.findIndex((e) => e.gid === gid);
		const entry = state[index];
		if (!entry) return refuse(`GID ${gid} is not found`);

		switch (method) {
			case 'aria2.tellStatus':
				return answer(pick(entry, args[1] as string[] | undefined));
			case 'aria2.remove':
			case 'aria2.forceRemove':
				if (!LIVE.includes(entry.status)) return refuse(`Active Download not found for GID#${gid}`);
				if (silentTracker && method === 'aria2.remove') return answer(gid);
				// A finished torrent ends as "complete", an unfinished one as "removed".
				entry.status = entry.completedLength === entry.totalLength ? 'complete' : 'removed';
				return answer(gid);
			case 'aria2.removeDownloadResult':
				if (LIVE.includes(entry.status)) {
					return refuse(`Could not remove download result of GID#${gid}`);
				}
				state.splice(index, 1);
				return answer('OK');
			case 'aria2.pause':
				entry.status = 'paused';
				return answer(gid);
			case 'aria2.unpause':
				entry.status = 'active';
				return answer(gid);
			default:
				return refuse(`No such method: ${method}`);
		}
	};

	return { fetch, calls, gids: () => state.map((e) => e.gid) };
}

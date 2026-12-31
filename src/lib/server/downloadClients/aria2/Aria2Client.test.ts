import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Aria2Client } from './Aria2Client';
import {
	ARIA2_HASH,
	duplicateAddEntry,
	fakeAria2,
	finishedMetadataEntry,
	httpEntry,
	metadataEntry,
	torrentEntry,
	type Aria2Entry
} from '../../../../test/aria2-fake';

describe('Aria2Client', () => {
	beforeEach(() => {
		vi.restoreAllMocks();
	});

	afterEach(() => {
		vi.unstubAllGlobals();
	});

	const gid = '0123456789abcdef';

	const baseStatus = {
		gid,
		status: 'active',
		totalLength: '1000',
		completedLength: '1000',
		downloadSpeed: '0',
		uploadSpeed: '1024',
		uploadLength: '500',
		eta: '0',
		dir: '/downloads',
		files: [{ path: '/downloads/test.mkv', length: '1000', selected: 'true' }],
		infoHash: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
		bittorrent: {
			announceList: [['http://tracker.example/announce']],
			info: { name: 'test' },
			mode: 'single'
		}
	};

	function mockTellStatus(status: Record<string, unknown>): ReturnType<typeof vi.fn> {
		return vi.fn(async (_url: string, init?: RequestInit) => {
			const payload = JSON.parse(String(init?.body ?? '{}')) as { method?: string };
			if (payload.method !== 'aria2.tellStatus') {
				return new Response(JSON.stringify({ jsonrpc: '2.0', id: '0', result: null }), {
					status: 200
				});
			}
			return new Response(
				JSON.stringify({ jsonrpc: '2.0', id: '0', result: { ...baseStatus, ...status } }),
				{ status: 200, headers: { 'Content-Type': 'application/json' } }
			);
		});
	}

	it('is not removable while actively seeding', async () => {
		vi.stubGlobal('fetch', mockTellStatus({}));

		const client = new Aria2Client({ host: 'localhost', port: 6800, useSsl: false });
		const download = await client.getDownload(gid);

		expect(download?.status).toBe('seeding');
		expect(download?.canBeRemoved).toBe(false);
	});

	it('is removable once aria2 marks the download complete', async () => {
		vi.stubGlobal('fetch', mockTellStatus({ status: 'complete', uploadSpeed: '0' }));

		const client = new Aria2Client({ host: 'localhost', port: 6800, useSsl: false });
		const download = await client.getDownload(gid);

		expect(download?.status).toBe('completed');
		expect(download?.canBeRemoved).toBe(true);
	});

	it('is not removable while downloading', async () => {
		vi.stubGlobal(
			'fetch',
			mockTellStatus({
				status: 'active',
				completedLength: '500',
				downloadSpeed: '1024',
				uploadSpeed: '0',
				uploadLength: '0'
			})
		);

		const client = new Aria2Client({ host: 'localhost', port: 6800, useSsl: false });
		const download = await client.getDownload(gid);

		expect(download?.status).toBe('downloading');
		expect(download?.canBeRemoved).toBe(false);
	});

	it('is not removable when paused before finishing', async () => {
		vi.stubGlobal(
			'fetch',
			mockTellStatus({
				status: 'paused',
				completedLength: '500',
				uploadSpeed: '0',
				uploadLength: '0'
			})
		);

		const client = new Aria2Client({ host: 'localhost', port: 6800, useSsl: false });
		const download = await client.getDownload(gid);

		expect(download?.status).toBe('paused');
		expect(download?.canBeRemoved).toBe(false);
	});

	describe('swarm signals', () => {
		it('maps connected seeders and downloaded bytes, and reports no data as stalled', async () => {
			vi.stubGlobal(
				'fetch',
				mockTellStatus({
					completedLength: '65',
					downloadSpeed: '0',
					uploadSpeed: '0',
					numSeeders: '0',
					connections: '1'
				})
			);
			const d = await new Aria2Client({ host: 'localhost', port: 6800, useSsl: false }).getDownload(
				gid
			);
			expect(d).toMatchObject({
				status: 'stalled',
				downloadedBytes: 65,
				connectedSeeds: 0,
				connectedPeers: 1,
				metadataPending: false
			});
		});

		it('flags a magnet download that has no metadata yet', async () => {
			vi.stubGlobal(
				'fetch',
				mockTellStatus({
					totalLength: '0',
					completedLength: '0',
					downloadSpeed: '100',
					uploadSpeed: '0',
					bittorrent: { announceList: [['http://tracker.example/announce']] }
				})
			);
			const d = await new Aria2Client({ host: 'localhost', port: 6800, useSsl: false }).getDownload(
				gid
			);
			expect(d?.metadataPending).toBe(true);
			expect(d?.status).toBe('stalled');
		});

		it('keeps a finished torrent that is not uploading as completed', async () => {
			vi.stubGlobal(
				'fetch',
				mockTellStatus({
					completedLength: '1000',
					totalLength: '1000',
					downloadSpeed: '0',
					uploadSpeed: '0',
					numSeeders: '0',
					connections: '0'
				})
			);
			const d = await new Aria2Client({ host: 'localhost', port: 6800, useSsl: false }).getDownload(
				gid
			);
			expect(d?.status).toBe('completed');
			expect(d?.progress).toBe(1);
			expect(d?.metadataPending).toBe(false);
		});

		it('leaves plain HTTP downloads alone', async () => {
			vi.stubGlobal(
				'fetch',
				mockTellStatus({
					completedLength: '65',
					downloadSpeed: '0',
					uploadSpeed: '0',
					bittorrent: undefined,
					infoHash: undefined
				})
			);
			const d = await new Aria2Client({ host: 'localhost', port: 6800, useSsl: false }).getDownload(
				gid
			);
			expect(d?.status).toBe('downloading');
			expect(d?.connectedSeeds).toBeUndefined();
		});
	});

	function connect(entries: Aria2Entry[]) {
		const aria2 = fakeAria2(entries);
		vi.stubGlobal('fetch', vi.fn(aria2.fetch));
		return { aria2, client: new Aria2Client({ host: 'localhost', port: 6800, useSsl: false }) };
	}

	describe('info hash', () => {
		it('reads it from the download and finds the torrent by it', async () => {
			const { client } = connect([torrentEntry()]);

			const [listed] = await client.getDownloads();
			expect(listed).toMatchObject({ id: 'b4d707e1897b303b', hash: ARIA2_HASH });
			expect(await client.getDownload(ARIA2_HASH)).toMatchObject({ id: 'b4d707e1897b303b' });
		});

		it('pauses and resumes by it', async () => {
			const { aria2, client } = connect([torrentEntry()]);

			await client.pauseDownload(ARIA2_HASH);
			await client.resumeDownload(ARIA2_HASH);

			expect(aria2.calls).toEqual([
				{ method: 'aria2.pause', gid: 'b4d707e1897b303b' },
				{ method: 'aria2.unpause', gid: 'b4d707e1897b303b' }
			]);
		});

		it('notices that a torrent is already there', async () => {
			const { aria2, client } = connect([torrentEntry()]);

			await expect(
				client.addDownload({ infoHash: ARIA2_HASH, category: 'tv' })
			).rejects.toMatchObject({
				isDuplicate: true
			});
			expect(aria2.calls).toEqual([]);
		});
	});

	describe('one download per torrent', () => {
		const REAL = '5ef75417d83f75a4';
		const real = () => torrentEntry({ gid: REAL, following: '7da68c3dc0233d7b' });

		it('reports the metadata step of a magnet while it is the only entry', async () => {
			const { client } = connect([metadataEntry()]);

			expect(await client.getDownloads()).toMatchObject([
				{ hash: ARIA2_HASH, status: 'stalled', metadataPending: true, contentPath: '' }
			]);
		});

		it('does not call a finished metadata step a finished download', async () => {
			const { client } = connect([
				metadataEntry({ status: 'complete', completedLength: '298', totalLength: '298' })
			]);

			expect(await client.getDownloads()).toMatchObject([
				{ status: 'stalled', progress: 0, size: 0 }
			]);
		});

		it('reports the real download once it exists', async () => {
			const { client } = connect([real(), finishedMetadataEntry(REAL)]);

			expect(await client.getDownloads()).toMatchObject([{ id: REAL, hash: ARIA2_HASH }]);
			expect(await client.getDownload('7da68c3dc0233d7b')).toMatchObject({ id: REAL });
		});

		it('leaves the finished metadata step out when the real download is gone', async () => {
			const { client } = connect([finishedMetadataEntry(REAL)]);

			expect(await client.getDownloads()).toEqual([]);
			expect(await client.getDownload(ARIA2_HASH)).toBeNull();
		});

		it('prefers the real download over a metadata step of the same torrent', async () => {
			const { client } = connect([real(), metadataEntry()]);

			expect(await client.getDownloads()).toMatchObject([{ id: REAL }]);
		});

		it('ignores the refused second add of a torrent', async () => {
			const { client } = connect([torrentEntry(), duplicateAddEntry()]);
			expect(await client.getDownloads()).toMatchObject([{ status: 'completed' }]);

			const gone = connect([duplicateAddEntry()]).client;
			expect(await gone.getDownloads()).toEqual([]);
		});

		it('prefers a completed download over an older failed one', async () => {
			const done = torrentEntry({ status: 'complete' });
			const failed = torrentEntry({ gid: 'aaaaaaaaaaaaaaaa', status: 'error', errorCode: '13' });
			const { client } = connect([done, failed]);

			expect(await client.getDownloads()).toMatchObject([{ id: done.gid, status: 'completed' }]);
		});

		it('prefers the running download over an older failed one', async () => {
			const failed = torrentEntry({ gid: 'aaaaaaaaaaaaaaaa', status: 'error', errorCode: '13' });
			const { client } = connect([torrentEntry(), failed]);

			expect(await client.getDownloads()).toMatchObject([{ id: 'b4d707e1897b303b' }]);
		});

		it('adds a torrent again that only ended in an error', async () => {
			const { client } = connect([torrentEntry({ status: 'error', errorCode: '13' })]);

			await expect(client.addDownload({ infoHash: ARIA2_HASH, category: 'tv' })).resolves.toBe(
				ARIA2_HASH
			);
		});

		it('drops a download that was removed before it finished', async () => {
			const removed = torrentEntry({ status: 'removed' }, { done: 98304 });
			const { client } = connect([removed]);

			expect(await client.getDownloads()).toEqual([]);
			expect(await client.getDownload(removed.gid)).toBeNull();
			await expect(client.addDownload({ infoHash: ARIA2_HASH, category: 'tv' })).resolves.toBe(
				ARIA2_HASH
			);
		});

		it('keeps plain HTTP downloads, each under its gid', async () => {
			const { client } = connect([httpEntry(), httpEntry({ gid: 'beb616ec8cf199bc' })]);

			expect((await client.getDownloads()).map((d) => d.hash)).toEqual([
				'99d5f070cfaa66a3',
				'beb616ec8cf199bc'
			]);
		});
	});

	describe('content path', () => {
		const contentPath = async (entry: Aria2Entry) =>
			(await connect([entry]).client.getDownloads())[0].contentPath;

		it('is the folder of a multi-file torrent', async () => {
			expect(await contentPath(torrentEntry())).toBe('/downloads/Example.Show.S01.1080p.WEB-GROUP');
		});

		it('is the folder when the download directory ends in a slash', async () => {
			// As aria2 1.37.0 sends it: the file paths then hold "//".
			expect(await contentPath(torrentEntry({}, { dir: '/downloads/' }))).toBe(
				'/downloads/Example.Show.S01.1080p.WEB-GROUP'
			);
		});

		it('is the file of a single-file torrent', async () => {
			const path = '/downloads/Example.Movie.2024.mkv';
			const single = torrentEntry({
				bittorrent: { info: { name: 'Example.Movie.2024.mkv' }, mode: 'single' },
				files: [{ path }]
			});

			expect(await contentPath(single)).toBe(path);
		});

		describe('on aria2 for Windows', () => {
			// As the Windows build of aria2 1.37.0 sends it: the directory as it was
			// given, with "\", the file paths with "/", and some characters of the
			// name as %XX in the file paths only.
			const multi = (name: string, dir: string, folder: string) =>
				torrentEntry({
					bittorrent: { info: { name }, mode: 'multi' },
					dir,
					files: [{ path: `${folder}/CD1/01 - One.flac` }, { path: `${folder}/02 - Two.flac` }]
				});

			it.each([
				{
					dir: 'Z:\\winrig\\dl',
					sent: 'Z:/winrig/dl/Example Album',
					is: 'Z:/winrig/dl/Example Album'
				},
				{ dir: 'C:\\music\\', sent: 'C:/music//Example Album', is: 'C:/music/Example Album' },
				{ dir: 'C:/music/', sent: 'C:/music//Example Album', is: 'C:/music/Example Album' },
				{
					dir: '\\\\server\\share\\dl',
					sent: '//server/share/dl/Example Album',
					is: '//server/share/dl/Example Album'
				},
				{
					dir: '\\\\server\\share\\dl\\',
					sent: '//server/share/dl//Example Album',
					is: '//server/share/dl/Example Album'
				}
			])('is the folder below $dir', async ({ dir, sent, is }) => {
				expect(await contentPath(multi('Example Album', dir, sent))).toBe(is);
			});

			it('is the folder with ":" and "?" of the name written as %XX', async () => {
				const name = 'Example Artist - What? Live: 2020';
				const folder = 'C:/music/Example Artist - What%3F Live%3A 2020';

				expect(await contentPath(multi(name, 'C:\\music', folder))).toBe(folder);
			});

			it('is the folder with the other characters aria2 escapes', async () => {
				// util::escapePath in aria2's source: " * : < > ? \ | of the name.
				const name = 'Example Show: "What?" <1*2> a\\b|c';
				const folder = 'C:/music/Example Show%3A %22What%3F%22 %3C1%2A2%3E a%5Cb%7Cc';

				expect(await contentPath(multi(name, 'C:\\music', folder))).toBe(folder);
			});

			it('is the file of a single-file torrent', async () => {
				const path = 'C:/music/Example%3A Single%3F.flac';
				const single = torrentEntry({
					bittorrent: { info: { name: 'Example: Single?.flac' }, mode: 'single' },
					dir: 'C:\\music',
					files: [{ path }]
				});

				expect(await contentPath(single)).toBe(path);
			});
		});

		it('is the folder of a name with ":" and "?" where aria2 writes them as they are', async () => {
			const folder = '/downloads/Example Artist - What? Live: 2020';
			const plain = torrentEntry({
				bittorrent: { info: { name: 'Example Artist - What? Live: 2020' }, mode: 'multi' },
				files: [{ path: `${folder}/01 - One.flac` }]
			});

			expect(await contentPath(plain)).toBe(folder);
		});

		it('keeps a backslash that is part of a folder name', async () => {
			const folder = '/downloads/a\\b/Example Album';
			const plain = torrentEntry({
				bittorrent: { info: { name: 'Example Album' }, mode: 'multi' },
				dir: '/downloads/a\\b',
				files: [{ path: `${folder}/01 - One.flac` }]
			});

			expect(await contentPath(plain)).toBe(folder);
		});

		it('is the folder of a name with a percent sign of its own', async () => {
			const folder = '/downloads/Example 100%3A Show';
			const plain = torrentEntry({
				bittorrent: { info: { name: 'Example 100%3A Show' }, mode: 'multi' },
				files: [{ path: `${folder}/Example.S01E01.mkv` }]
			});

			expect(await contentPath(plain)).toBe(folder);
		});

		it('stays the first file when the files are not in the torrent folder', async () => {
			const moved = torrentEntry({ files: [{ path: '/elsewhere/episode.mkv' }] });

			expect(await contentPath(moved)).toBe('/elsewhere/episode.mkv');
		});
	});

	describe('moving and removing', () => {
		const flags = async (entry: Aria2Entry) => (await connect([entry]).client.getDownloads())[0];

		it('keeps a torrent that seeds with nothing to upload', async () => {
			expect(await flags(torrentEntry())).toMatchObject({
				status: 'completed',
				canMoveFiles: false,
				canBeRemoved: false
			});
		});

		it('has nothing to move or remove for a finished metadata step', async () => {
			const step = metadataEntry({ status: 'complete', completedLength: '298' });

			expect(await flags(step)).toMatchObject({ canMoveFiles: false, canBeRemoved: false });
		});

		it('keeps a finished torrent that is paused', async () => {
			expect(await flags(torrentEntry({ status: 'paused' }))).toMatchObject({
				canMoveFiles: false,
				canBeRemoved: false
			});
		});

		it('releases a torrent aria2 has completed', async () => {
			expect(await flags(torrentEntry({ status: 'complete', seeder: undefined }))).toMatchObject({
				canMoveFiles: true,
				canBeRemoved: true
			});
		});
	});

	describe('removing', () => {
		const GID = 'b4d707e1897b303b';

		it('removes a completed torrent from the result list', async () => {
			const { aria2, client } = connect([torrentEntry({ status: 'complete' })]);

			await client.removeDownload(ARIA2_HASH);

			expect(aria2.calls).toEqual([{ method: 'aria2.removeDownloadResult', gid: GID }]);
			expect(aria2.gids()).toEqual([]);
		});

		it('stops a running torrent and removes what is left of it', async () => {
			const { aria2, client } = connect([torrentEntry()]);

			await client.removeDownload(ARIA2_HASH);

			expect(aria2.calls.map((c) => c.method)).toEqual([
				'aria2.remove',
				'aria2.removeDownloadResult'
			]);
			expect(aria2.gids()).toEqual([]);
		});

		it('waits for aria2 to finish stopping', async () => {
			vi.useFakeTimers();
			const aria2 = fakeAria2([torrentEntry()]);
			let refusals = 2;
			vi.stubGlobal(
				'fetch',
				vi.fn(async (url: string, init?: RequestInit) =>
					String(init?.body).includes('removeDownloadResult') && refusals-- > 0
						? new Response('{}', { status: 400 })
						: aria2.fetch(url, init)
				)
			);
			const client = new Aria2Client({ host: 'localhost', port: 6800, useSsl: false });

			const removal = client.removeDownload(ARIA2_HASH);
			await vi.runAllTimersAsync();
			await removal;
			vi.useRealTimers();

			expect(aria2.gids()).toEqual([]);
			expect(aria2.calls.map((c) => c.method)).not.toContain('aria2.forceRemove');
		});

		it('takes a refused forced stop for a download that stopped by itself', async () => {
			vi.useFakeTimers();
			const aria2 = fakeAria2([torrentEntry()]);
			let refusals = 3;
			vi.stubGlobal(
				'fetch',
				vi.fn(async (url: string, init?: RequestInit) =>
					String(init?.body).includes('removeDownloadResult') && refusals-- > 0
						? new Response('{}', { status: 400 })
						: aria2.fetch(url, init)
				)
			);
			const client = new Aria2Client({ host: 'localhost', port: 6800, useSsl: false });

			const removal = client.removeDownload(ARIA2_HASH);
			await vi.runAllTimersAsync();
			await expect(removal).resolves.toBeUndefined();
			vi.useRealTimers();

			expect(aria2.gids()).toEqual([]);
		});

		async function removeWithSilentTracker() {
			vi.useFakeTimers();
			const aria2 = fakeAria2([torrentEntry()], { silentTracker: true });
			vi.stubGlobal('fetch', vi.fn(aria2.fetch));
			const client = new Aria2Client({ host: 'localhost', port: 6800, useSsl: false });

			const removal = client.removeDownload(ARIA2_HASH);
			await vi.runAllTimersAsync();
			await removal;
			vi.useRealTimers();
			return { aria2, client };
		}

		it('forces the stop when aria2 waits for a silent tracker', async () => {
			const { aria2 } = await removeWithSilentTracker();

			expect(aria2.calls.map((c) => c.method)).toEqual([
				'aria2.remove',
				'aria2.removeDownloadResult',
				'aria2.removeDownloadResult',
				'aria2.removeDownloadResult',
				'aria2.forceRemove',
				'aria2.removeDownloadResult'
			]);
			expect(aria2.gids()).toEqual([]);
		});

		it('can add the torrent again once such a removal has returned', async () => {
			const { aria2, client } = await removeWithSilentTracker();

			await client.addDownload({ infoHash: ARIA2_HASH, category: 'tv' });

			expect(aria2.calls.at(-1)).toEqual({ method: 'aria2.addUri' });
			expect(await client.getDownloads()).toEqual([]);
		});

		it('gives up without an error when aria2 will not let go', async () => {
			vi.useFakeTimers();
			const aria2 = fakeAria2([torrentEntry()]);
			vi.stubGlobal(
				'fetch',
				vi.fn(async (url: string, init?: RequestInit) => {
					const body = String(init?.body);
					if (body.includes('removeDownloadResult')) return new Response('{}', { status: 400 });
					if (/aria2\.(remove|forceRemove)"/.test(body)) return Response.json({ result: 'ok' });
					return aria2.fetch(url, init);
				})
			);

			const client = new Aria2Client({ host: 'localhost', port: 6800, useSsl: false });

			const started = Date.now();
			const removal = client.removeDownload(ARIA2_HASH);
			await vi.runAllTimersAsync();
			await expect(removal).resolves.toBeUndefined();
			// The queue's delete route gives a client 3 seconds.
			expect(Date.now() - started).toBeLessThanOrEqual(2500);
			vi.useRealTimers();

			// Still there, and said to be there.
			expect(await client.getDownloads()).toHaveLength(1);
		});

		it('asks once when two of the lists hold the same download', async () => {
			const aria2 = fakeAria2([torrentEntry()]);
			vi.stubGlobal(
				'fetch',
				vi.fn(async (url: string, init?: RequestInit) =>
					String(init?.body).includes('aria2.tellStopped')
						? Response.json({ result: [torrentEntry({ status: 'removed' })] })
						: aria2.fetch(url, init)
				)
			);
			const client = new Aria2Client({ host: 'localhost', port: 6800, useSsl: false });

			await client.removeDownload(ARIA2_HASH);

			expect(aria2.calls.map((c) => c.method)).toEqual([
				'aria2.remove',
				'aria2.removeDownloadResult'
			]);
		});

		it('removes every entry of the torrent and nothing else', async () => {
			const real = torrentEntry({ status: 'complete', following: '7da68c3dc0233d7b' });
			const { aria2, client } = connect([
				finishedMetadataEntry(GID),
				real,
				duplicateAddEntry(),
				httpEntry()
			]);

			await client.removeDownload(ARIA2_HASH);

			expect(aria2.gids()).toEqual([httpEntry().gid]);
		});

		it('takes a gid as well', async () => {
			const { aria2, client } = connect([httpEntry(), torrentEntry({ status: 'complete' })]);

			await client.removeDownload(httpEntry().gid);

			expect(aria2.gids()).toEqual([GID]);
		});

		it('does nothing for a download aria2 no longer has', async () => {
			const { aria2, client } = connect([httpEntry()]);

			await client.removeDownload(ARIA2_HASH);

			expect(aria2.calls).toEqual([]);
		});
	});
});

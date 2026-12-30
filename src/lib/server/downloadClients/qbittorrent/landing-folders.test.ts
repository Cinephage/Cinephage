import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { findUnreachableFolders, landingFolder, type SaveSettings } from './landing-folders.js';
import { QBittorrentClient } from './QBittorrentClient.js';

const settings = (values: Partial<SaveSettings> = {}): SaveSettings => ({
	defaultPath: '/downloads',
	autoManaged: false,
	categories: {},
	...values
});

describe('landingFolder', () => {
	it('is the default folder without automatic management, whatever the category says', () => {
		expect(landingFolder('movies', settings({ categories: { movies: '/films' } }))).toBe(
			'/downloads'
		);
	});

	it('is the folder of the category with automatic management', () => {
		const auto = settings({
			autoManaged: true,
			categories: { movies: '/films', tv: '', anime: 'cartoons', win: 'D:\\Films' }
		});
		expect(landingFolder('movies', auto)).toBe('/films');
		expect(landingFolder('win', auto)).toBe('D:\\Films');
		expect(landingFolder('anime', auto)).toBe('/downloads/cartoons');
		expect(landingFolder('tv', auto)).toBe('/downloads/tv');
		expect(landingFolder('unknown', auto)).toBe('/downloads/unknown');
		expect(landingFolder('', auto)).toBe('/downloads');
	});

	it('does not guess the folder of a subcategory', () => {
		expect(landingFolder('video/movies', settings({ autoManaged: true }))).toBeNull();
	});
});

describe('findUnreachableFolders', () => {
	let root: string;
	const both = { categories: { movie: 'movies', tv: 'tv' } };

	beforeEach(async () => {
		root = await mkdtemp(join(tmpdir(), 'landing-'));
		await mkdir(join(root, 'dl'));
	});
	afterEach(() => rm(root, { recursive: true, force: true }));

	it('accepts a folder both sides see at the same place', async () => {
		const defaultPath = join(root, 'dl');
		expect(await findUnreachableFolders(both, settings({ defaultPath }))).toEqual([]);
	});

	it('accepts a category folder that the first download will create', async () => {
		const auto = settings({ defaultPath: join(root, 'dl'), autoManaged: true });
		expect(await findUnreachableFolders(both, auto)).toEqual([]);
	});

	it('follows the path mapping', async () => {
		const mapped = { ...both, localPath: join(root, 'dl'), remotePath: '/in/the/client' };
		expect(
			await findUnreachableFolders(mapped, settings({ defaultPath: '/in/the/client' }))
		).toEqual([]);
		expect(
			await findUnreachableFolders(
				mapped,
				settings({
					defaultPath: '/in/the/client',
					autoManaged: true,
					categories: { movies: '/somewhere/else' }
				})
			)
		).toEqual([{ media: 'movie', path: '/somewhere/else' }]);
	});

	it('reports a default folder Cinephage cannot find, and the category folder that is not used', async () => {
		const defaultPath = join(root, 'missing', 'dl');
		const found = await findUnreachableFolders(
			both,
			settings({ defaultPath, categories: { movies: join(root, 'dl') } })
		);
		expect(found).toEqual([
			{
				media: 'movie',
				path: defaultPath,
				ignoredCategory: { name: 'movies', path: join(root, 'dl') }
			},
			{ media: 'tv', path: defaultPath }
		]);
	});

	it('does not take the root of the disk or a file for a download folder', async () => {
		const top = settings({ defaultPath: '/no-such-folder-at-the-root' });
		expect(await findUnreachableFolders(both, top)).toHaveLength(2);
		await writeFile(join(root, 'file'), '');
		const file = settings({ defaultPath: join(root, 'file', 'x') });
		expect(await findUnreachableFolders(both, file)).toHaveLength(2);
	});

	describe('for music', () => {
		const music = { categories: { music: 'music' } };

		it('leaves the folder to qBittorrent when there is no client path', async () => {
			const defaultPath = join(root, 'dl');
			const categories = { music: '/somewhere/else' };
			expect(
				await findUnreachableFolders(
					music,
					settings({ defaultPath, autoManaged: true, categories })
				)
			).toEqual([{ media: 'music', path: '/somewhere/else' }]);
			expect(await findUnreachableFolders(music, settings({ defaultPath, categories }))).toEqual(
				[]
			);
		});

		it('looks in the client path, where the album is sent, whatever qBittorrent does', async () => {
			const elsewhere = settings({
				defaultPath: '/somewhere',
				autoManaged: true,
				categories: { music: '/somewhere/else' }
			});
			const mapped = { ...music, localPath: join(root, 'dl'), remotePath: '/in/the/client/' };
			expect(await findUnreachableFolders(mapped, elsewhere)).toEqual([]);
			// The category folder is not to blame for a wrong local path.
			const wrong = { ...mapped, localPath: join(root, 'missing') };
			expect(await findUnreachableFolders(wrong, { ...elsewhere, autoManaged: false })).toEqual([
				{ media: 'music', path: '/in/the/client/music' }
			]);
		});
	});

	it('leaves out what the client does not download', async () => {
		const missing = settings({ defaultPath: join(root, 'missing', 'dl') });
		const found = await findUnreachableFolders({ categories: { tv: 'tv' } }, missing);
		expect(found.map(({ media }) => media)).toEqual(['tv']);
	});
});

describe('connection test', () => {
	afterEach(() => vi.unstubAllGlobals());

	const answers: Record<string, unknown> = {
		'/api/v2/app/version': 'v5.1.0',
		'/api/v2/app/webapiVersion': '2.11.4',
		'/api/v2/app/preferences': { save_path: '/no-such-folder/dl', auto_tmm_enabled: false },
		'/api/v2/torrents/categories': { movies: { name: 'movies', savePath: '/films' } }
	};
	const run = (mediaFolders?: { categories: { movie: string } }) => {
		vi.stubGlobal(
			'fetch',
			vi.fn(async (url: string | URL | Request) => {
				const path = new URL(String(url)).pathname;
				if (path === '/api/v2/auth/login') {
					return new Response('Ok.', { headers: { 'set-cookie': 'SID=x; path=/' } });
				}
				const answer = answers[path];
				return typeof answer === 'string' ? new Response(answer) : Response.json(answer);
			})
		);
		return new QBittorrentClient({
			host: 'localhost',
			port: 8080,
			useSsl: false,
			mediaFolders
		}).test();
	};

	it('still passes, and names the folder that is out of reach', async () => {
		const result = await run({ categories: { movie: 'movies' } });
		expect(result.success).toBe(true);
		expect(result.details?.categories).toEqual(['movies']);
		expect(result.details?.unreachableFolders).toEqual([
			{
				media: 'movie',
				path: '/no-such-folder/dl',
				ignoredCategory: { name: 'movies', path: '/films' }
			}
		]);
	});

	it('checks no folder when it is not asked to', async () => {
		const result = await run();
		expect(result.success).toBe(true);
		expect(result.details).not.toHaveProperty('unreachableFolders');
	});
});

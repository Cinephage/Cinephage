import { describe, expect, it } from 'vitest';
import { mkdtemp, writeFile, symlink, mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { StreamingDiskScanner } from './StreamingDiskScanner.js';

async function createTempDir() {
	const root = await mkdtemp(join(tmpdir(), 'cinephage-test-scanner-'));
	return root;
}

async function cleanup(root: string) {
	await rm(root, { recursive: true, force: true });
}

const fakeVideo = Buffer.alloc(11 * 1024 * 1024, 'x');

describe('StreamingDiskScanner', () => {
	it('propagates the error when the root path itself cannot be opened', async () => {
		const scanner = new StreamingDiskScanner();
		const missingRoot = join(tmpdir(), 'cinephage-missing-root-scan-test');

		await expect(async () => {
			for await (const _batch of scanner.scan(missingRoot)) {
				// The generator must not yield anything for an inaccessible root.
			}
		}).rejects.toThrow();
	});

	it('discovers video files in a directory tree', async () => {
		const root = await createTempDir();
		await mkdir(join(root, 'Movies', 'Some Movie (2020)'), { recursive: true });
		await writeFile(join(root, 'Movies', 'Some Movie (2020)', 'Movie.mkv'), fakeVideo);
		await writeFile(join(root, 'Movies', 'Trailer.mp4'), fakeVideo);
		await writeFile(join(root, 'random.txt'), 'text');
		await mkdir(join(root, '.hidden'), { recursive: true });
		await writeFile(join(root, '.hidden', 'secret.mkv'), fakeVideo);

		const scanner = new StreamingDiskScanner({ batchSize: 2 });
		const batches: Array<Array<{ relativePath: string }>> = [];
		for await (const batch of scanner.scan(root)) {
			batches.push(batch);
		}

		const allFiles = batches.flat();
		expect(allFiles).toHaveLength(2);

		const paths = allFiles.map((f) => f.relativePath).sort();
		expect(paths).toEqual([
			join('Movies', 'Some Movie (2020)', 'Movie.mkv'),
			join('Movies', 'Trailer.mp4')
		]);

		await cleanup(root);
	});

	it('traverses an excluded dot-prefixed folder when it contains a tracked movie path', async () => {
		const root = await createTempDir();
		const movieFolder = join(root, '...And Justice for All (1979)');
		const moviePath = join(movieFolder, '...And Justice for All (1979).mkv');
		await mkdir(movieFolder, { recursive: true });
		await writeFile(moviePath, fakeVideo);
		await writeFile(join(movieFolder, 'sample.mkv'), fakeVideo);

		await mkdir(join(root, '.hidden'), { recursive: true });
		await writeFile(join(root, '.hidden', 'secret.mkv'), fakeVideo);

		const scanner = new StreamingDiskScanner({ alwaysScanPaths: [moviePath] });
		const allFiles: Array<{ relativePath: string }> = [];
		for await (const batch of scanner.scan(root)) {
			allFiles.push(...batch);
		}

		expect(allFiles.map((file) => file.relativePath)).toEqual([
			join('...And Justice for All (1979)', '...And Justice for All (1979).mkv')
		]);

		await cleanup(root);
	});

	it('excludes samples and extras folders', async () => {
		const root = await createTempDir();
		await mkdir(join(root, 'Season 1'), { recursive: true });
		await writeFile(join(root, 'Season 1', 'Episode 01.mkv'), fakeVideo);
		await mkdir(join(root, 'Sample'), { recursive: true });
		await writeFile(join(root, 'Sample', 'sample.mkv'), fakeVideo);
		await mkdir(join(root, 'Extras'), { recursive: true });
		await writeFile(join(root, 'Extras', 'behind.mkv'), fakeVideo);

		const scanner = new StreamingDiskScanner({ mediaType: 'tv' });
		const allFiles: Array<{ relativePath: string }> = [];
		for await (const batch of scanner.scan(root)) {
			allFiles.push(...batch);
		}

		expect(allFiles).toHaveLength(1);
		expect(allFiles[0].relativePath).toBe(join('Season 1', 'Episode 01.mkv'));

		await cleanup(root);
	});

	it('respects custom blocked extensions', async () => {
		const root = await createTempDir();
		await writeFile(join(root, 'show.mkv'), fakeVideo);
		await writeFile(join(root, 'bad.webm'), fakeVideo);

		const scanner = new StreamingDiskScanner({ blockedExtensions: ['.webm'] });
		const allFiles: Array<{ relativePath: string }> = [];
		for await (const batch of scanner.scan(root)) {
			allFiles.push(...batch);
		}

		expect(allFiles).toHaveLength(1);
		expect(allFiles[0].relativePath).toBe('show.mkv');

		await cleanup(root);
	});

	it('handles symlinked files', async () => {
		const root = await createTempDir();
		const target = join(root, 'real.mkv');
		await writeFile(target, fakeVideo);
		const link = join(root, 'link.mkv');
		await symlink(target, link);

		const scanner = new StreamingDiskScanner();
		const allFiles: Array<{ relativePath: string }> = [];
		for await (const batch of scanner.scan(root)) {
			allFiles.push(...batch);
		}

		expect(allFiles).toHaveLength(2);

		await cleanup(root);
	});

	it('yields batches respecting batch size', async () => {
		const root = await createTempDir();
		for (let i = 0; i < 5; i++) {
			await writeFile(join(root, `video-${i}.mkv`), fakeVideo);
		}

		const scanner = new StreamingDiskScanner({ batchSize: 2 });
		const batches: Array<Array<{ relativePath: string }>> = [];
		for await (const batch of scanner.scan(root)) {
			batches.push(batch);
		}

		expect(batches).toHaveLength(3);
		expect(batches[0]).toHaveLength(2);
		expect(batches[1]).toHaveLength(2);
		expect(batches[2]).toHaveLength(1);

		await cleanup(root);
	});
});

describe('StreamingDiskScanner extras filtering', () => {
	it('skips the standard extras folders beside a movie', async () => {
		const root = await createTempDir();
		const movie = join(root, 'Inception (2010)');
		await mkdir(movie, { recursive: true });
		await writeFile(join(movie, 'Inception (2010) 1080p.mkv'), fakeVideo);

		for (const folder of [
			'Extras',
			'Featurettes',
			'Behind The Scenes',
			'Deleted Scenes',
			'Interviews',
			'Scenes',
			'Shorts',
			'Trailers',
			'Teasers',
			'Bloopers',
			'Outtakes',
			'Gag Reel',
			'Other',
			'Bonus',
			'Bonus Features',
			'Special Features',
			'Sample'
		]) {
			await mkdir(join(movie, folder), { recursive: true });
			await writeFile(join(movie, folder, 'clip.mkv'), fakeVideo);
		}

		const scanner = new StreamingDiskScanner();
		const allFiles: Array<{ relativePath: string }> = [];
		for await (const batch of scanner.scan(root)) {
			allFiles.push(...batch);
		}

		expect(allFiles.map((file) => file.relativePath)).toEqual([
			join('Inception (2010)', 'Inception (2010) 1080p.mkv')
		]);

		await cleanup(root);
	});

	it('skips extras delivered as files', async () => {
		const root = await createTempDir();
		await mkdir(join(root, 'Inception (2010)'), { recursive: true });
		for (const name of [
			'Inception (2010) 1080p.mkv',
			'Inception (2010) - Trailer.mkv',
			'Inception (2010) - Behind The Scenes.mkv',
			'Inception (2010).sample.mkv',
			'sample.mkv',
			'sample-inception.mkv'
		]) {
			await writeFile(join(root, 'Inception (2010)', name), fakeVideo);
		}

		const scanner = new StreamingDiskScanner();
		const allFiles: Array<{ relativePath: string }> = [];
		for await (const batch of scanner.scan(root)) {
			allFiles.push(...batch);
		}

		expect(allFiles.map((file) => file.relativePath)).toEqual([
			join('Inception (2010)', 'Inception (2010) 1080p.mkv')
		]);

		await cleanup(root);
	});

	it('keeps a TV episode whose title ends in an extras word', async () => {
		const root = await createTempDir();
		await mkdir(join(root, 'Season 06'), { recursive: true });
		await writeFile(
			join(
				root,
				'Season 06',
				'South Park (1997) - S06E05 - The New Terrance and Phillip Movie Trailer.strm'
			),
			fakeVideo
		);

		const scanner = new StreamingDiskScanner({ mediaType: 'tv' });
		const allFiles: Array<{ relativePath: string }> = [];
		for await (const batch of scanner.scan(root)) {
			allFiles.push(...batch);
		}

		expect(allFiles).toHaveLength(1);

		await cleanup(root);
	});

	it('keeps a title that only contains an extras word', async () => {
		const root = await createTempDir();
		await mkdir(join(root, 'The Trailer Park Boys (2006)'), { recursive: true });
		await writeFile(
			join(root, 'The Trailer Park Boys (2006)', 'The Trailer Park Boys (2006).mkv'),
			fakeVideo
		);
		await mkdir(join(root, 'The Sample (2019)'), { recursive: true });
		await writeFile(join(root, 'The Sample (2019)', 'The Sample (2019).mkv'), fakeVideo);
		await writeFile(join(root, 'Interview (2007).mkv'), fakeVideo);

		const scanner = new StreamingDiskScanner();
		const allFiles: Array<{ relativePath: string }> = [];
		for await (const batch of scanner.scan(root)) {
			allFiles.push(...batch);
		}

		expect(allFiles).toHaveLength(3);

		await cleanup(root);
	});

	it('keeps a movie whose title is an extras word', async () => {
		const root = await createTempDir();
		// A year-less folder and a year-less file: the title is the whole name, so
		// neither the folder rule nor the file rule may claim it.
		await mkdir(join(root, 'The Interview'), { recursive: true });
		await writeFile(join(root, 'The Interview', 'The Interview.mkv'), fakeVideo);
		await mkdir(join(root, 'Shorts'), { recursive: true });
		await writeFile(join(root, 'Shorts', 'Shorts.mkv'), fakeVideo);
		await mkdir(join(root, 'Shorts (2009)'), { recursive: true });
		await writeFile(join(root, 'Shorts (2009)', 'Shorts (2009).mkv'), fakeVideo);
		await writeFile(join(root, 'The Trailer.mkv'), fakeVideo);

		const scanner = new StreamingDiskScanner({ mediaType: 'movie' });
		const allFiles: Array<{ relativePath: string }> = [];
		for await (const batch of scanner.scan(root)) {
			allFiles.push(...batch);
		}

		expect(allFiles.map((file) => file.relativePath).sort()).toEqual([
			join('Shorts (2009)', 'Shorts (2009).mkv'),
			join('Shorts', 'Shorts.mkv'),
			join('The Interview', 'The Interview.mkv'),
			'The Trailer.mkv'
		]);

		await cleanup(root);
	});

	it('drops the extras of a film whose title is an extras word', async () => {
		const root = await createTempDir();
		const movie = join(root, 'The Interview (2014)');
		await mkdir(movie, { recursive: true });
		await writeFile(join(movie, 'The Interview (2014).mkv'), fakeVideo);
		await writeFile(join(movie, 'The Interview (2014) - Interview.mkv'), fakeVideo);
		await writeFile(join(movie, 'The Interview (2014).trailer.mkv'), fakeVideo);

		const scanner = new StreamingDiskScanner({ mediaType: 'movie' });
		const allFiles: Array<{ relativePath: string }> = [];
		for await (const batch of scanner.scan(root)) {
			allFiles.push(...batch);
		}

		expect(allFiles.map((file) => file.relativePath)).toEqual([
			join('The Interview (2014)', 'The Interview (2014).mkv')
		]);

		await cleanup(root);
	});
});

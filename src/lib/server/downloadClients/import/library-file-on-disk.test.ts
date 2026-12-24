import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdir, mkdtemp, rm, symlink, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { libraryFileProblem } from './library-file-on-disk.js';

describe('libraryFileProblem', () => {
	let dir: string;

	async function fileOfSize(name: string, size: number): Promise<string> {
		const path = join(dir, name);
		await writeFile(path, '');
		await truncate(path, size);
		return path;
	}

	beforeEach(async () => {
		dir = await mkdtemp(join(tmpdir(), 'cinephage-library-file-'));
	});

	afterEach(async () => {
		await rm(dir, { recursive: true, force: true });
	});

	it('confirms a regular file of the recorded size', async () => {
		const path = await fileOfSize('Film.mkv', 4096);
		expect(await libraryFileProblem(path, 4096)).toBeNull();
	});

	it('confirms a small text file such as a .strm placeholder', async () => {
		const path = join(dir, 'Film.strm');
		await writeFile(path, 'https://example.com/stream');
		expect(await libraryFileProblem(path, 26)).toBeNull();
	});

	it('reports a file that is not there', async () => {
		expect(await libraryFileProblem(join(dir, 'Film.mkv'), 4096)).toBe('missing');
	});

	it('reports a file whose folder is not there', async () => {
		expect(await libraryFileProblem(join(dir, 'Season 01', 'Episode.mkv'), 4096)).toBe('missing');
	});

	it('reports a path that runs through a file', async () => {
		const path = await fileOfSize('Film.mkv', 4096);
		expect(await libraryFileProblem(join(path, 'Film.mkv'), 4096)).toBe('missing');
	});

	it('reports a file of another size', async () => {
		const path = await fileOfSize('Film.mkv', 4095);
		expect(await libraryFileProblem(path, 4096)).toBe('size differs');
		expect(await libraryFileProblem(path, 4094)).toBe('size differs');
	});

	it('reports a folder in place of the file', async () => {
		const path = join(dir, 'Film.mkv');
		await mkdir(path);
		expect(await libraryFileProblem(path, 4096)).toBe('not a regular file');
	});

	it('cannot confirm a row that records no size', async () => {
		const path = await fileOfSize('Film.mkv', 4096);
		expect(await libraryFileProblem(path, null)).toBe('no recorded size');
		expect(await libraryFileProblem(path, undefined)).toBe('no recorded size');
	});

	describe('a symlinked library entry', () => {
		it('is confirmed through the link when the target is there', async () => {
			const target = await fileOfSize('download.mkv', 4096);
			const link = join(dir, 'Film.mkv');
			await symlink(target, link);
			expect(await libraryFileProblem(link, 4096)).toBeNull();
		});

		it('is judged by the size of its target, not of the link', async () => {
			const target = await fileOfSize('download.mkv', 4095);
			const link = join(dir, 'Film.mkv');
			await symlink(target, link);
			expect(await libraryFileProblem(link, 4096)).toBe('size differs');
		});

		it('is missing when the target is gone', async () => {
			const link = join(dir, 'Film.mkv');
			await symlink(join(dir, 'download.mkv'), link);
			expect(await libraryFileProblem(link, 4096)).toBe('missing');
		});

		it('is not confirmed when the link cannot be resolved', async () => {
			const link = join(dir, 'Film.mkv');
			await symlink(link, link);
			expect(await libraryFileProblem(link, 4096)).toBe('check failed');
		});
	});
});

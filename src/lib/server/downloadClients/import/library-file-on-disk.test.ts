import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdir, mkdtemp, rm, symlink, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { libraryFileIsThere, libraryFileProblem } from './library-file-on-disk.js';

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

describe('libraryFileIsThere', () => {
	let dir: string;

	beforeEach(async () => {
		dir = await mkdtemp(join(tmpdir(), 'cinephage-library-file-'));
	});

	afterEach(async () => {
		await rm(dir, { recursive: true, force: true });
	});

	it('is true for a file, whatever its size', async () => {
		const path = join(dir, 'Episode.mkv');
		await writeFile(path, 'anything');
		expect(await libraryFileIsThere(path)).toBe(true);
	});

	it('is true for a link to a file', async () => {
		await writeFile(join(dir, 'Episode.mkv'), 'anything');
		await symlink(join(dir, 'Episode.mkv'), join(dir, 'Link.mkv'));
		expect(await libraryFileIsThere(join(dir, 'Link.mkv'))).toBe(true);
	});

	it('is false for an empty file', async () => {
		await writeFile(join(dir, 'Episode.mkv'), '');
		expect(await libraryFileIsThere(join(dir, 'Episode.mkv'))).toBe(false);
	});

	it('is false when nothing is there', async () => {
		expect(await libraryFileIsThere(join(dir, 'Episode.mkv'))).toBe(false);
		expect(await libraryFileIsThere(join(dir, 'Season 01', 'Episode.mkv'))).toBe(false);
	});

	it('is false for a link that leads nowhere, a folder, and a path below a file', async () => {
		await symlink(join(dir, 'gone.mkv'), join(dir, 'Link.mkv'));
		await mkdir(join(dir, 'Folder.mkv'));
		await writeFile(join(dir, 'File'), 'anything');
		expect(await libraryFileIsThere(join(dir, 'Link.mkv'))).toBe(false);
		expect(await libraryFileIsThere(join(dir, 'Folder.mkv'))).toBe(false);
		expect(await libraryFileIsThere(join(dir, 'File', 'Episode.mkv'))).toBe(false);
	});

	it('is true when the check cannot tell', async () => {
		// A name that cannot be looked up: the answer is an error other than "not
		// there". Windows calls a name that is only too long "not there".
		expect(await libraryFileIsThere(join(dir, 'Episode\0.mkv'))).toBe(true);
	});
});

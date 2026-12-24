import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const disk = vi.hoisted(() => ({ twoDisks: false, copyFails: false, deletionFails: false }));

vi.mock('node:fs/promises', async (importOriginal) => {
	const real = await importOriginal<typeof import('node:fs/promises')>();
	const errno = (code: string) => Object.assign(new Error(code), { code });
	return {
		...real,
		rename: async (from: string, to: string) => {
			const crosses = from.includes('source') !== to.includes('source');
			if (disk.twoDisks && crosses) throw errno('EXDEV');
			return real.rename(from, to);
		},
		cp: async (from: string, to: string, options: object) => {
			if (disk.copyFails) {
				await real.mkdir(to, { recursive: true });
				await real.writeFile(join(to, 'half.mkv'), 'ha');
				throw errno('ENOSPC');
			}
			return real.cp(from, to, options);
		},
		rm: async (path: string, options: object) => {
			if (disk.deletionFails && path.includes('moved')) throw errno('ENOTEMPTY');
			return real.rm(path, options);
		}
	};
});

const {
	movedSourcePath,
	moveDirectoryWithinRoots,
	removeMovedSource,
	removeMovedSourceRest,
	removeUnfinishedCopy,
	unfinishedCopyPath
} = await import('./move-helpers.js');

let base: string;
let source: string;
let destination: string;

beforeEach(async () => {
	Object.assign(disk, { twoDisks: false, copyFails: false, deletionFails: false });
	base = await mkdtemp(join(tmpdir(), 'move-'));
	source = join(base, 'source');
	destination = join(base, 'dest');
	await mkdir(join(source, 'Film (2020)'), { recursive: true });
	await mkdir(destination);
	await writeFile(join(source, 'Film (2020)', 'film.mkv'), 'film');
});

afterEach(() => rm(base, { recursive: true, force: true }));

const move = () => moveDirectoryWithinRoots(source, 'Film (2020)', destination);

describe('moveDirectoryWithinRoots', () => {
	it('renames on one disk and copies to another', async () => {
		expect((await move()).mode).toBe('rename');

		await rm(destination, { recursive: true });
		await mkdir(destination);
		await mkdir(join(source, 'Film (2020)'));
		await writeFile(join(source, 'Film (2020)', 'film.mkv'), 'film');
		disk.twoDisks = true;

		expect((await move()).mode).toBe('copy-delete');
		expect(await readdir(destination)).toEqual(['Film (2020)']);
		expect(await readFile(join(destination, 'Film (2020)', 'film.mkv'), 'utf8')).toBe('film');
		// The caller deletes it, once the library points to the copy.
		expect(await readdir(source)).toEqual(['Film (2020)']);
	});

	it('leaves nothing behind when the disk fills up, so a later try works', async () => {
		Object.assign(disk, { twoDisks: true, copyFails: true });
		await expect(move()).rejects.toThrow('ENOSPC');
		expect(await readdir(destination)).toEqual([]);
		expect(await readdir(join(source, 'Film (2020)'))).toEqual(['film.mkv']);

		disk.copyFails = false;
		expect((await move()).mode).toBe('copy-delete');
	});

	it('starts over after a copy that a restart cut', async () => {
		disk.twoDisks = true;
		const unfinished = unfinishedCopyPath(join(destination, 'Film (2020)'));
		await mkdir(unfinished);
		await writeFile(join(unfinished, 'film.mkv'), 'fi');

		expect((await move()).mode).toBe('copy-delete');
		expect(await readdir(destination)).toEqual(['Film (2020)']);
		expect(await readFile(join(destination, 'Film (2020)', 'film.mkv'), 'utf8')).toBe('film');
	});

	it('accepts a folder that is at its destination already', async () => {
		await move();
		expect((await move()).mode).toBe('noop');
	});

	it('refuses to write over another folder, and a folder that is nowhere', async () => {
		await mkdir(join(destination, 'Film (2020)'));
		await expect(move()).rejects.toThrow('already exists');

		await rm(join(destination, 'Film (2020)'), { recursive: true });
		await rm(join(source, 'Film (2020)'), { recursive: true });
		await expect(move()).rejects.toThrow('does not exist');
	});
});

describe('removeUnfinishedCopy', () => {
	it('removes the unfinished copy only', async () => {
		await mkdir(join(destination, 'Film (2020)'));
		expect(await removeUnfinishedCopy(destination, 'Film (2020)')).toBe(false);

		await mkdir(unfinishedCopyPath(join(destination, 'Film (2020)')));
		expect(await removeUnfinishedCopy(destination, 'Film (2020)')).toBe(true);
		expect(await readdir(destination)).toEqual(['Film (2020)']);
	});
});

describe('removeMovedSource', () => {
	it('deletes the source', async () => {
		await removeMovedSource(source, 'Film (2020)');
		expect(await readdir(source)).toEqual([]);
	});

	it('leaves nothing under the name of the source when the deletion is cut', async () => {
		disk.deletionFails = true;
		await expect(removeMovedSource(source, 'Film (2020)')).rejects.toThrow('ENOTEMPTY');
		const rest = basename(movedSourcePath(join(source, 'Film (2020)')));
		expect(await readdir(source)).toEqual([rest]);
		expect(rest).toMatch(/^\./);

		disk.deletionFails = false;
		expect(await removeMovedSourceRest(source, 'Film (2020)')).toBe(true);
		expect(await readdir(source)).toEqual([]);
		expect(await removeMovedSourceRest(source, 'Film (2020)')).toBe(false);
	});
});

/**
 * A transfer removes the file at the destination before it writes the new one.
 * That is only safe when the source is another file and is there: a file that
 * is transferred onto itself is the only copy, and so is the file at the
 * destination when the source is gone.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	link,
	lstat,
	mkdir,
	mkdtemp,
	readFile,
	readdir,
	rm,
	symlink,
	writeFile
} from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import {
	createSymlinkImport,
	ImportMode,
	transferFile,
	transferFileWithMode,
	type TransferOptions
} from './FileTransfer.js';

/** A linked folder that hides where it leads, as a second mount of a disk does. */
const secondMount = vi.hoisted(() => ({ path: null as string | null }));
vi.mock('fs/promises', async (importOriginal) => {
	const actual = await importOriginal<typeof import('fs/promises')>();
	return {
		...actual,
		realpath: async (path: string) =>
			secondMount.path && path.startsWith(secondMount.path) ? path : actual.realpath(path)
	};
});

const CONTENT = 'the only copy';
const NAME = 'Example Film (2020).mkv';

/** Every way an import transfers a file, apart from a plain move. */
const MODES: { name: string; options: TransferOptions }[] = [
	{
		name: 'by default, with the source deleted afterwards',
		options: { importMode: ImportMode.Auto, canMoveFiles: true }
	},
	{
		name: 'by default, with the source kept',
		options: { importMode: ImportMode.Auto, canMoveFiles: false }
	},
	{
		name: 'by default, where hardlinks are switched off',
		options: { importMode: ImportMode.Auto, canMoveFiles: true, preferHardlink: false }
	},
	{ name: 'as a hardlink', options: { importMode: ImportMode.HardlinkOrCopy } },
	{ name: 'as a copy', options: { importMode: ImportMode.Copy } },
	{
		name: 'as a copy that keeps links',
		options: { importMode: ImportMode.Copy, preserveSymlinks: true }
	},
	{ name: 'as a symlink', options: { importMode: ImportMode.Symlink } }
];

let work: string;
let library: string;
let file: string;

beforeEach(async () => {
	work = await mkdtemp(join(tmpdir(), 'cinephage-onto-itself-'));
	library = join(work, 'library');
	await mkdir(library);
	file = join(library, NAME);
	await writeFile(file, CONTENT);
});

afterEach(async () => {
	secondMount.path = null;
	await rm(work, { recursive: true, force: true });
});

/** The file is still the one regular file in its folder, with its content. */
async function expectUntouched(): Promise<void> {
	expect(await readdir(library)).toEqual([NAME]);
	expect((await lstat(file)).isFile()).toBe(true);
	expect(await readFile(file, 'utf8')).toBe(CONTENT);
}

function expectRefused(result: { success: boolean; error?: string }): void {
	expect(result.success).toBe(false);
	expect(result.error).toContain('Source and destination are the same file');
}

describe('a file that is transferred onto itself', () => {
	it.each(MODES)('is refused and stays where it is: $name', async ({ options }) => {
		const result = await transferFileWithMode(file, file, options);

		expectRefused(result);
		await expectUntouched();
	});

	it('control: stays where it is when it is moved', async () => {
		const result = await transferFileWithMode(file, file, { importMode: ImportMode.Move });

		expect(result.success).toBe(true);
		await expectUntouched();
	});

	it('is refused when the two paths are only written differently', async () => {
		const writtenDifferently = join(library, '..', basename(library), NAME);

		const result = await transferFileWithMode(file, writtenDifferently, {
			importMode: ImportMode.Auto,
			canMoveFiles: true
		});

		expectRefused(result);
		await expectUntouched();
	});

	// The album import calls the two functions below directly.
	it.each([
		{ preferHardlink: true, mode: 'hardlink' },
		{ preferHardlink: false, mode: 'copy' }
	])('is refused by transferFile ($mode)', async ({ preferHardlink, mode }) => {
		const result = await transferFile(file, file, preferHardlink);

		expectRefused(result);
		expect(result.mode).toBe(mode);
		await expectUntouched();
	});

	it('is refused by createSymlinkImport', async () => {
		const result = await createSymlinkImport(file, file);

		expectRefused(result);
		expect(result.mode).toBe('symlink');
		await expectUntouched();
	});

	it.each(MODES)('is refused when a linked folder leads to it: $name', async ({ options }) => {
		const alias = join(work, 'downloads');
		await symlink(library, alias);

		const result = await transferFileWithMode(join(alias, NAME), file, options);

		expectRefused(result);
		await expectUntouched();
	});

	it.each(MODES)(
		'is refused when a linked folder leads to the destination: $name',
		async ({ options }) => {
			const alias = join(work, 'media');
			await symlink(library, alias);

			const result = await transferFileWithMode(file, join(alias, NAME), options);

			expectRefused(result);
			await expectUntouched();
		}
	);

	describe.each([
		{ side: 'source', paths: (mounted: string) => [mounted, file] },
		{ side: 'destination', paths: (mounted: string) => [file, mounted] }
	])('with the $side on a second mount of the disk', ({ paths }) => {
		let from: string;
		let to: string;

		beforeEach(async () => {
			secondMount.path = join(work, 'mounted');
			await symlink(library, secondMount.path);
			[from, to] = paths(join(secondMount.path, NAME));
		});

		it.each(MODES)('is refused: $name', async ({ options }) => {
			const result = await transferFileWithMode(from, to, options);

			expectRefused(result);
			await expectUntouched();
		});

		it('stays where it is when it is moved', async () => {
			const result = await transferFileWithMode(from, to, { importMode: ImportMode.Move });

			expect(result).toMatchObject({ success: true, mode: 'move' });
			await expectUntouched();
		});
	});

	it('is refused under the short name that Windows gives it', async ({ skip }) => {
		if (process.platform !== 'win32') skip('Only Windows has short names');
		const command = `for %I in ("${file}") do @echo %~snxI`;
		const shortName = spawnSync('cmd.exe', ['/d', '/c', command], {
			encoding: 'utf8',
			windowsVerbatimArguments: true
		}).stdout.trim();
		if (shortName === NAME) skip('This disk has no short names');

		const result = await transferFileWithMode(file, join(library, shortName), {
			importMode: ImportMode.Auto,
			canMoveFiles: true
		});

		expectRefused(result);
		await expectUntouched();
	});

	it.each(MODES)('is refused when the source is a link to it: $name', async ({ options }) => {
		const downloads = join(work, 'downloads');
		await mkdir(downloads);
		const linkToIt = join(downloads, 'Example.Film.2020.1080p.WEB.x264-GRP.mkv');
		await symlink(file, linkToIt);

		const result = await transferFileWithMode(linkToIt, file, options);

		expectRefused(result);
		await expectUntouched();
		expect((await lstat(linkToIt)).isSymbolicLink()).toBe(true);
	});

	describe('when the entry in the library is a link to the file', () => {
		let entry: string;

		beforeEach(async () => {
			const elsewhere = join(work, 'elsewhere');
			await mkdir(elsewhere);
			await writeFile(join(elsewhere, NAME), CONTENT);
			await rm(file);
			await symlink(join(elsewhere, NAME), file);
			entry = file;
		});

		async function expectLinkKept(): Promise<void> {
			expect(await readdir(library)).toEqual([NAME]);
			expect((await lstat(entry)).isSymbolicLink()).toBe(true);
			expect(await readFile(entry, 'utf8')).toBe(CONTENT);
		}

		it.each(MODES)('is refused and keeps the link: $name', async ({ options }) => {
			const result = await transferFileWithMode(entry, entry, options);

			expectRefused(result);
			await expectLinkKept();
		});

		it.each(MODES)('is refused when a linked folder leads to it: $name', async ({ options }) => {
			const alias = join(work, 'downloads');
			await symlink(library, alias);

			const result = await transferFileWithMode(join(alias, NAME), entry, options);

			expectRefused(result);
			await expectLinkKept();
		});
	});

	it('keeps a link to nothing that is linked onto itself', async () => {
		const brokenLink = join(work, 'Gone Film (2019).mkv');
		await symlink(join(work, 'nothing.mkv'), brokenLink);

		const result = await createSymlinkImport(brokenLink, brokenLink);

		expectRefused(result);
		expect((await lstat(brokenLink)).isSymbolicLink()).toBe(true);
	});

	it('control on a case-sensitive disk: keeps its content under another spelling of its name', async () => {
		const otherSpelling = join(library, NAME.toLowerCase());

		await transferFileWithMode(file, otherSpelling, {
			importMode: ImportMode.Auto,
			canMoveFiles: true
		});

		// Where both spellings name the one file the transfer is refused, elsewhere
		// it is an ordinary move. Either way one file is left, with its content.
		const names = await readdir(library);
		expect(names).toHaveLength(1);
		expect(await readFile(join(library, names[0]), 'utf8')).toBe(CONTENT);
	});

	it('control: a hard link of the source at the destination is still replaced', async () => {
		const destination = join(library, 'Example Film (2020) - linked.mkv');
		await link(file, destination);

		const result = await transferFileWithMode(file, destination, {
			importMode: ImportMode.Auto,
			canMoveFiles: true
		});

		expect(result).toMatchObject({ success: true, mode: 'move' });
		expect(await readdir(library)).toEqual([basename(destination)]);
		expect(await readFile(destination, 'utf8')).toBe(CONTENT);
	});

	it('control: a link to the source at the destination is still replaced', async () => {
		const downloads = join(work, 'downloads');
		await mkdir(downloads);
		const source = join(downloads, 'Example.Film.2020.1080p.WEB.x264-GRP.mkv');
		await writeFile(source, 'the new file');
		await rm(file);
		await symlink(source, file);

		const result = await transferFile(source, file, false);

		expect(result).toMatchObject({ success: true, mode: 'copy' });
		expect((await lstat(file)).isFile()).toBe(true);
		expect(await readFile(file, 'utf8')).toBe('the new file');
		expect(await readFile(source, 'utf8')).toBe('the new file');
	});
});

describe('a file at the destination when the source is gone', () => {
	const gone = () => join(work, 'Gone Film (2019).mkv');

	it.each([
		{ preferHardlink: true, mode: 'hardlink' },
		{ preferHardlink: false, mode: 'copy' }
	])('is kept by transferFile ($mode)', async ({ preferHardlink }) => {
		const result = await transferFile(gone(), file, preferHardlink);

		expect(result.success).toBe(false);
		await expectUntouched();
	});

	it('is kept by transferFile when the source is a link to nothing', async () => {
		const brokenLink = join(work, 'Linked Film (2019).mkv');
		await symlink(gone(), brokenLink);

		const result = await transferFile(brokenLink, file, true, true);

		expect(result.success).toBe(false);
		await expectUntouched();
	});

	it('is kept by createSymlinkImport', async () => {
		const result = await createSymlinkImport(gone(), file);

		expect(result.success).toBe(false);
		await expectUntouched();
	});

	it('control: createSymlinkImport still links to a source that is a link to nothing', async () => {
		const brokenLink = join(work, 'Linked Film (2019).mkv');
		await symlink(gone(), brokenLink);
		const destination = join(work, 'Second Link (2019).mkv');

		const result = await createSymlinkImport(brokenLink, destination);

		expect(result).toMatchObject({ success: true, mode: 'symlink' });
		expect((await lstat(destination)).isSymbolicLink()).toBe(true);
	});

	it('control: a file at the destination is replaced when the source is there', async () => {
		const source = join(work, 'Example.Film.2020.1080p.WEB.x264-GRP.mkv');
		await writeFile(source, 'the new file');

		const result = await transferFile(source, file, false);

		expect(result).toMatchObject({ success: true, mode: 'copy' });
		expect(await readFile(file, 'utf8')).toBe('the new file');
		expect(await readFile(source, 'utf8')).toBe('the new file');
	});
});

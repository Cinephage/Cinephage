/**
 * FileTransfer.moveFile() Safety Tests
 *
 * Validates all safety guards: no-op for identical paths, parent-path
 * collision detection, source-first verification, and filesystem operations
 * against real temp directory files.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
	moveFile,
	moveToRecycleBin,
	removeEmptyDirectories,
	fileExists,
	deletePhysicalFile,
	isRootFolderAvailable,
	applyFileMode,
	resolvePermissionMode,
	transferFileWithMode,
	ImportMode
} from './FileTransfer';
import { mkdtemp, writeFile, readdir, rm, mkdir } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { tmpdir } from 'node:os';
import { stat } from 'node:fs/promises';

describe('moveFile safety guards', () => {
	let tmpDir: string;

	beforeEach(async () => {
		tmpDir = await mkdtemp(join(tmpdir(), 'cinephage-movefile-test-'));
	});

	afterEach(async () => {
		await rm(tmpDir, { recursive: true, force: true });
	});

	async function createFile(name: string, content = 'test content'): Promise<string> {
		const path = join(tmpDir, name);
		await writeFile(path, content);
		return path;
	}

	describe('source === destination (no-op guard)', () => {
		it('returns success without deleting the file', async () => {
			const file = await createFile('movie.mkv', 'hello world');

			const result = await moveFile(file, file);

			expect(result.success).toBe(true);
			expect(result.mode).toBe('move');

			// File must still exist and have its original content.
			const stillExists = await fileExists(file);
			expect(stillExists).toBe(true);
			const s = await stat(file);
			expect(s.size).toBe(11);
		});

		it('returns success when paths differ syntactically but resolve identically', async () => {
			const file = await createFile('movie.mkv', 'hello world');
			// path/../path/movie.mkv resolves to path/movie.mkv
			const aliasedPath = join(tmpDir, '..', basename(tmpDir), 'movie.mkv');

			const result = await moveFile(file, aliasedPath);

			expect(result.success).toBe(true);
			const stillExists = await fileExists(file);
			expect(stillExists).toBe(true);
		});

		it('fails when source does not exist even when paths match', async () => {
			const nonexistent = join(tmpDir, 'does-not-exist.mkv');

			const result = await moveFile(nonexistent, nonexistent);

			expect(result.success).toBe(false);
			expect(result.error).toContain('does not exist');
		});
	});

	describe('source existence verification', () => {
		it('fails before deleting destination when source is missing', async () => {
			const dest = await createFile('existing-dest.mkv', 'dest content');
			const source = join(tmpDir, 'missing-source.mkv');

			const result = await moveFile(source, dest);

			expect(result.success).toBe(false);
			expect(result.error).toContain('Source file not found');

			// Destination must be untouched.
			const destStillExists = await fileExists(dest);
			expect(destStillExists).toBe(true);
			const s = await stat(dest);
			expect(s.size).toBe(12);
		});
	});

	describe('parent-path collision guard', () => {
		it('refuses to move a file into its own descendant directory', async () => {
			const file = await createFile('movie.mkv', 'content');

			// Pretend file IS the directory we're trying to move into.
			// The collision check is: dest starts with source + '/'
			const destPath = join(file, 'nested', 'file.mkv');

			const result = await moveFile(file, destPath);

			expect(result.success).toBe(false);
			expect(result.error).toContain('child of the source path');
		});

		it('allows moves to unrelated directories', async () => {
			const source = await createFile('movie.mkv', 'content');
			const dest = join(tmpDir, 'other-dir', 'movie.mkv');

			const result = await moveFile(source, dest);

			expect(result.success).toBe(true);
			const stillExists = await fileExists(dest);
			expect(stillExists).toBe(true);
			const srcExists = await fileExists(source);
			expect(srcExists).toBe(false);
		});
	});

	describe('actual file move', () => {
		it('moves a file to a new path and removes source', async () => {
			const source = await createFile('source.mkv', 'hello world');
			const dest = join(tmpDir, 'sub', 'dest.mkv');

			const result = await moveFile(source, dest);

			expect(result.success).toBe(true);
			expect(result.mode).toBe('move');

			const destExists = await fileExists(dest);
			expect(destExists).toBe(true);
			const srcExists = await fileExists(source);
			expect(srcExists).toBe(false);

			const s = await stat(dest);
			expect(s.size).toBe(11);
		});

		it('creates deep missing destination parents (letter-bucket targets) and succeeds', async () => {
			const source = await createFile('movie.mkv', 'nested content');
			// Letter-bucket naming: T/Title (2026) [tmdbid-x]/movie.mkv -
			// neither T nor the title folder exists yet.
			const dest = join(tmpDir, 'T', 'Title (2026) [tmdbid-1]', 'movie.mkv');

			const result = await moveFile(source, dest);

			expect(result.success).toBe(true);
			expect(result.mode).toBe('move');
			expect(await fileExists(dest)).toBe(true);
			expect(await fileExists(source)).toBe(false);
			const s = await stat(dest);
			expect(s.size).toBe(14);
		});

		it('overwrites an existing destination when moving', async () => {
			const source = await createFile('source.mkv', 'new content');
			const dest = await createFile('dest.mkv', 'old content');

			const result = await moveFile(source, dest);

			expect(result.success).toBe(true);

			const destExists = await fileExists(dest);
			expect(destExists).toBe(true);
			const s = await stat(dest);
			expect(s.size).toBe(11); // new content
		});
	});

	describe('case-insensitive rename safety (Radarr pattern)', () => {
		it('handles case-only renames without data loss', async () => {
			const source = await createFile('Movie.mkv', 'case test content');
			// Same directory, different case
			const dest = join(tmpDir, 'movie.mkv');

			const result = await moveFile(source, dest);

			expect(result.success).toBe(true);

			// On a case-insensitive disk both names always "exist": only the
			// listing tells which one the file has.
			expect(await readdir(tmpDir)).toEqual(['movie.mkv']);

			const s = await stat(dest);
			expect(s.size).toBe(17);
		});
	});
});

describe('isRootFolderAvailable', () => {
	it('tells a folder with content from an empty mount point and a missing one', async () => {
		const root = await mkdtemp(join(tmpdir(), 'cinephage-root-available-'));
		try {
			expect(await isRootFolderAvailable(root)).toBe(false);
			await mkdir(join(root, 'Movie (2020)'));
			expect(await isRootFolderAvailable(root)).toBe(true);
			expect(await isRootFolderAvailable(join(root, 'missing'))).toBe(false);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});
});

describe('deletePhysicalFile', () => {
	let tmpDir: string;

	beforeEach(async () => {
		tmpDir = await mkdtemp(join(tmpdir(), 'cinephage-deletephysical-'));
	});

	afterEach(async () => {
		await rm(tmpDir, { recursive: true, force: true });
	});

	it('unlinks the file when recycleEnabled is false', async () => {
		const filePath = join(tmpDir, 'movie.mkv');
		await writeFile(filePath, 'content');

		await deletePhysicalFile(filePath, false, tmpDir);

		expect(await fileExists(filePath)).toBe(false);
		// recycle bin must NOT have been created
		expect(await fileExists(join(tmpDir, '.trash'))).toBe(false);
	});

	it('moves the file to the recycle bin when recycleEnabled is true', async () => {
		const moviesDir = join(tmpDir, 'Movies');
		await mkdir(moviesDir, { recursive: true });
		const filePath = join(moviesDir, 'movie.mkv');
		await writeFile(filePath, 'content');

		await deletePhysicalFile(filePath, true, tmpDir);

		// original gone
		expect(await fileExists(filePath)).toBe(false);
		// recycle bin preserves path structure beneath root folder
		const trashPath = join(tmpDir, '.trash', 'Movies', 'movie.mkv');
		expect(await fileExists(trashPath)).toBe(true);
	});

	it('is a no-op when the file does not exist', async () => {
		const missing = join(tmpDir, 'nope.mkv');

		await expect(deletePhysicalFile(missing, false, tmpDir)).resolves.toBeUndefined();
		await expect(deletePhysicalFile(missing, true, tmpDir)).resolves.toBeUndefined();
	});
});

// Windows has no POSIX modes: chmod only sets read-only there and every file reads 0666.
describe.skipIf(process.platform === 'win32')('file permissions', () => {
	let tmpDir: string;
	let originalUmask: number;

	beforeEach(async () => {
		tmpDir = await mkdtemp(join(tmpdir(), 'cinephage-permissions-test-'));
		// Simulate the container entrypoint's restrictive umask (issue #617):
		// without a default, a freshly copied media file lands at 0600.
		originalUmask = process.umask(0o077);
	});

	afterEach(async () => {
		process.umask(originalUmask);
		await rm(tmpDir, { recursive: true, force: true });
	});

	it('defaults a freshly transferred file to 0644 when no permission option is configured', async () => {
		const src = join(tmpDir, 'source.mkv');
		const dst = join(tmpDir, 'dest.mkv');
		await writeFile(src, 'content');
		await writeFile(dst, 'content');

		await applyFileMode(
			dst,
			await resolvePermissionMode(src, { preservePermissions: false, chmodFile: '' })
		);

		const info = await stat(dst);
		expect(info.mode & 0o777).toBe(0o644);
	});

	it('still honors an explicit chmodFile override', async () => {
		const src = join(tmpDir, 'source.mkv');
		const dst = join(tmpDir, 'dest.mkv');
		await writeFile(src, 'content');
		await writeFile(dst, 'content');

		await applyFileMode(
			dst,
			await resolvePermissionMode(src, { preservePermissions: false, chmodFile: '600' })
		);

		const info = await stat(dst);
		expect(info.mode & 0o777).toBe(0o600);
	});

	it('still honors preservePermissions (copies the source file mode)', async () => {
		const src = join(tmpDir, 'source.mkv');
		const dst = join(tmpDir, 'dest.mkv');
		await writeFile(src, 'content');
		await writeFile(dst, 'content');
		const { chmod } = await import('node:fs/promises');
		await chmod(src, 0o640);

		await applyFileMode(
			dst,
			await resolvePermissionMode(src, { preservePermissions: true, chmodFile: '' })
		);

		const info = await stat(dst);
		expect(info.mode & 0o777).toBe(0o640);
	});

	it('applies the permission policy inside the transfer itself', async () => {
		// The transfer is the only place that sees the source before a move
		// removes it, so it must own the destination's mode. A copy under the
		// container umask would otherwise land 0600.
		const src = join(tmpDir, 'source.mkv');
		const dst = join(tmpDir, 'copied', 'dest.mkv');
		await writeFile(src, 'content');
		const { chmod } = await import('node:fs/promises');
		await chmod(src, 0o640);

		const result = await transferFileWithMode(src, dst, {
			importMode: ImportMode.Copy,
			permissions: { preservePermissions: true, chmodFile: '' }
		});

		expect(result.success).toBe(true);
		expect(result.mode).toBe('copy');
		const info = await stat(dst);
		expect(info.mode & 0o777).toBe(0o640);
	});

	it('normalizes to 0644 inside the transfer when no permission option is configured', async () => {
		const src = join(tmpDir, 'source.mkv');
		const dst = join(tmpDir, 'copied', 'dest.mkv');
		await writeFile(src, 'content');

		await transferFileWithMode(src, dst, {
			importMode: ImportMode.Copy,
			permissions: { preservePermissions: false, chmodFile: '' }
		});

		const info = await stat(dst);
		expect(info.mode & 0o777).toBe(0o644);
	});

	it('leaves the destination alone when the caller passes no permission policy', async () => {
		// Batch/administrative callers that never configured permissions keep
		// the previous behaviour: transfer, no chmod.
		const src = join(tmpDir, 'source.mkv');
		const dst = join(tmpDir, 'copied', 'dest.mkv');
		await writeFile(src, 'content');

		await transferFileWithMode(src, dst, { importMode: ImportMode.Copy });

		const info = await stat(dst);
		expect(info.mode & 0o777).toBe(0o600);
	});

	it('keeps the source mode when the source is gone by the time the mode is applied', async () => {
		// A move deletes the source, so reading its mode afterwards is
		// impossible - the mode has to be captured before the transfer or the
		// destination keeps the umask mode (0600) and a media server running
		// under another UID cannot read the imported file.
		const src = join(tmpDir, 'source.mkv');
		const dst = join(tmpDir, 'dest.mkv');
		await writeFile(src, 'content');
		const { chmod } = await import('node:fs/promises');
		await chmod(src, 0o640);

		const mode = await resolvePermissionMode(src, { preservePermissions: true, chmodFile: '' });
		await moveFile(src, dst);
		expect(await fileExists(src)).toBe(false);
		await applyFileMode(dst, mode);

		const info = await stat(dst);
		expect(info.mode & 0o777).toBe(0o640);
	});
});

describe('folders around a file', () => {
	let root: string;

	beforeEach(async () => {
		root = await mkdtemp(join(tmpdir(), 'cinephage-folders-test-'));
	});

	afterEach(async () => {
		await rm(root, { recursive: true, force: true });
	});

	it('keeps the folders of a file in the recycle bin', async () => {
		const file = join(root, 'Show', 'Season 1', 'a.mkv');
		await mkdir(join(root, 'Show', 'Season 1'), { recursive: true });
		await writeFile(file, 'x');

		await moveToRecycleBin(file, root);

		expect(await fileExists(file)).toBe(false);
		expect(await fileExists(join(root, '.trash', 'Show', 'Season 1', 'a.mkv'))).toBe(true);
	});

	it('removes empty folders up to the one it stops at', async () => {
		const stop = join(root, 'downloads');
		await mkdir(join(stop, 'a', 'b'), { recursive: true });

		await removeEmptyDirectories(join(stop, 'a', 'b'), stop);

		expect(await fileExists(join(stop, 'a'))).toBe(false);
		expect(await fileExists(stop)).toBe(true);
	});

	it('leaves folders outside the one it stops at', async () => {
		const sibling = join(root, 'downloads-old');
		await mkdir(sibling);

		await removeEmptyDirectories(sibling, join(root, 'downloads'));

		expect(await fileExists(sibling)).toBe(true);
	});
});

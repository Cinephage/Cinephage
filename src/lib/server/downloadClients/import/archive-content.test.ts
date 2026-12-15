import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { containsArchives, isArchiveFileName } from './archive-content';
import { maxAttemptsMessage } from '../monitoring/import-attempts';

describe('isArchiveFileName', () => {
	it.each([
		'Movie.2026.1080p-GRP.rar',
		'movie.part01.rar',
		'movie.r00',
		'movie.r123',
		'movie.001',
		'movie.zip',
		'movie.7Z'
	])('recognises %s', (name) => {
		expect(isArchiveFileName(name)).toBe(true);
	});

	it.each(['movie.mkv', 'movie.nfo', 'movie.sfv', 'Movie.2026.1080p.rarbg.mp4', 'movie.mp3'])(
		'ignores %s',
		(name) => {
			expect(isArchiveFileName(name)).toBe(false);
		}
	);
});

describe('containsArchives', () => {
	let dir: string;

	beforeEach(async () => {
		dir = await mkdtemp(join(tmpdir(), 'cp-archive-'));
	});

	afterEach(async () => {
		await rm(dir, { recursive: true, force: true });
	});

	it('finds a RAR set next to an nfo', async () => {
		await writeFile(join(dir, 'release.nfo'), 'nfo');
		await writeFile(join(dir, 'release.part01.rar'), 'rar');
		await writeFile(join(dir, 'release.part02.rar'), 'rar');

		expect(await containsArchives(dir)).toBe(true);
	});

	it('finds archives in a subfolder', async () => {
		await mkdir(join(dir, 'CD1'));
		await writeFile(join(dir, 'CD1', 'release.r00'), 'rar');

		expect(await containsArchives(dir)).toBe(true);
	});

	it('answers false for a folder without archives', async () => {
		await writeFile(join(dir, 'release.nfo'), 'nfo');

		expect(await containsArchives(dir)).toBe(false);
	});

	it('checks a single file by its name', async () => {
		const file = join(dir, 'release.zip');
		await writeFile(file, 'zip');

		expect(await containsArchives(file)).toBe(true);
	});

	it('answers false for a missing path', async () => {
		expect(await containsArchives(join(dir, 'missing'))).toBe(false);
	});
});

describe('maxAttemptsMessage', () => {
	it('keeps the last reason', () => {
		expect(maxAttemptsMessage(11, 'No video files found in download')).toBe(
			'Import failed after 11 attempts: No video files found in download'
		);
	});

	it('falls back to the bare count without a reason', () => {
		expect(maxAttemptsMessage(11, null)).toBe('Import failed after 11 attempts');
		expect(maxAttemptsMessage(11, '  ')).toBe('Import failed after 11 attempts');
	});

	it('does not nest an earlier max-attempts message', () => {
		expect(maxAttemptsMessage(12, 'Import failed after 11 attempts')).toBe(
			'Import failed after 12 attempts'
		);
	});
});

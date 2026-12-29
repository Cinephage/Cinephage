import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { keepVersionSuffix, movieVersionFileName } from './version-file-name.js';

const uhd = { relativePath: 'Movie (2020)-GROUP.mkv', quality: { resolution: '2160p' } };

describe('movieVersionFileName', () => {
	let folder: string;

	beforeEach(() => {
		folder = mkdtempSync(join(tmpdir(), 'cinephage-version-name-'));
		writeFileSync(join(folder, uhd.relativePath), 'uhd');
	});

	afterEach(() => rmSync(folder, { recursive: true, force: true }));

	it('gives out the name of a version whose file is gone', () => {
		rmSync(join(folder, uhd.relativePath));

		expect(movieVersionFileName('Movie (2020)-GROUP.mkv', '1080p', [uhd], folder)).toBe(
			'Movie (2020)-GROUP.mkv'
		);
	});

	it('leaves a free name alone', () => {
		expect(movieVersionFileName('Movie (2020)-OTHER.mkv', '1080p', [uhd], folder)).toBe(
			'Movie (2020)-OTHER.mkv'
		);
	});

	it('adds the resolution when another version has the name', () => {
		expect(movieVersionFileName('Movie (2020)-GROUP.mkv', '1080p', [uhd], folder)).toBe(
			'Movie (2020)-GROUP - 1080p.mkv'
		);
	});

	it('keeps the name of a file of the same resolution, which it replaces', () => {
		expect(movieVersionFileName('Movie (2020)-GROUP.mkv', '2160p', [uhd], folder)).toBe(
			'Movie (2020)-GROUP.mkv'
		);
	});

	it('does not take the name of another version when its own resolution is unknown', () => {
		expect(movieVersionFileName('Movie (2020)-GROUP.mkv', undefined, [uhd], folder)).toBe(
			'Movie (2020)-GROUP - unknown.mkv'
		);
	});
});

describe('keepVersionSuffix', () => {
	it('keeps the resolution that tells two versions apart', () => {
		expect(keepVersionSuffix('Movie (2020) - 1080p.mkv', 'Movie (2020).mkv', '1080p')).toBe(
			'Movie (2020) - 1080p.mkv'
		);
	});

	it('gives any other file the new name', () => {
		expect(keepVersionSuffix('movie.2020.1080p.mkv', 'Movie (2020).mkv', '1080p')).toBe(
			'Movie (2020).mkv'
		);
	});
});

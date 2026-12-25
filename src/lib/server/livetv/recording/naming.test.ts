import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { episodeOf, newRecordingPath } from './naming.js';

describe('episodeOf', () => {
	const read = (value: string, system?: string) =>
		episodeOf({ episodeNumbers: [{ system, value }] });

	it('reads both ways guides number episodes', () => {
		expect(read('1.4.0/1', 'xmltv_ns')).toBe('S02E05');
		expect(read(' 0/3 . 11/22 . ', 'xmltv_ns')).toBe('S01E12');
		expect(read('S3 E07', 'onscreen')).toBe('S03E07');
		expect(read('S01E02')).toBe('S01E02');
	});

	it('says nothing without a season', () => {
		expect(read('.4.', 'xmltv_ns')).toBeNull();
		expect(read('Episode 4', 'onscreen')).toBeNull();
		expect(episodeOf(null)).toBeNull();
	});
});

describe('newRecordingPath', () => {
	let folder: string;
	beforeEach(() => (folder = mkdtempSync(join(tmpdir(), 'cinephage-naming-'))));
	afterEach(() => rmSync(folder, { recursive: true, force: true }));

	const startTime = new Date(2026, 11, 24, 20, 55).toISOString();
	const name = (title: string, episode: string | null = null, episodeTitle: string | null = null) =>
		newRecordingPath(folder, { title, episode, episodeTitle, startTime });

	it('stays inside the folder, whatever the title', async () => {
		expect(await name('../../etc: "x"/y')).toBe(
			join(folder, '-..-etc x -y', '-..-etc x -y - 2026-12-24 20.55.ts')
		);
		expect(await name('Show', 'S01E02', 'Who?')).toBe(
			join(folder, 'Show', 'Show - S01E02 - Who.ts')
		);
	});

	it('never writes over another recording', async () => {
		const first = await name('Film');
		mkdirSync(join(folder, 'Film'));
		writeFileSync(first, '');
		expect(await name('Film')).toBe(join(folder, 'Film', 'Film - 2026-12-24 20.55 (2).ts'));
	});
});

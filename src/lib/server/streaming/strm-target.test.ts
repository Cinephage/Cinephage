import { describe, it, expect, afterAll } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { firstStrmStreamUrl, readStrmStreamUrl } from './strm-target.js';

const dir = mkdtempSync(join(tmpdir(), 'cinephage-strm-target-'));

afterAll(() => {
	rmSync(dir, { recursive: true, force: true });
});

describe('strm launch target', () => {
	it('strips the owner api key from a Cinephage session URL', () => {
		expect(
			firstStrmStreamUrl(
				'http://192.168.11.47:3000/api/streaming/session/movie/1239193?api_key=secret%20key\n'
			)
		).toBe('/api/streaming/session/movie/1239193');
		expect(
			firstStrmStreamUrl(
				'http://cinephage:3000/api/streaming/session/tv/42/1/3?api_key=secret&refresh=1'
			)
		).toBe('/api/streaming/session/tv/42/1/3?refresh=1');
	});

	it('keeps external URLs and skips blank/BOM lines', () => {
		expect(
			firstStrmStreamUrl('\uFEFF\n\nhttps://provider.example/live/abc.m3u8?token=xyz\n')
		).toBe('https://provider.example/live/abc.m3u8?token=xyz');
		expect(firstStrmStreamUrl('just text\n/movie/1')).toBeNull();
	});

	it('reads the first URL from a file and tolerates missing files', async () => {
		const file = join(dir, 'Remote.strm');
		writeFileSync(file, 'http://host:3000/api/streaming/session/movie/7?api_key=k\n', 'utf8');
		expect(await readStrmStreamUrl(file)).toBe('/api/streaming/session/movie/7');
		expect(await readStrmStreamUrl(join(dir, 'missing.strm'))).toBeNull();
	});
});

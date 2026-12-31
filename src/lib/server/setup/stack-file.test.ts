import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readStackFile } from './stack-file.js';

const valid = {
	version: 1,
	mediaRoot: '/data/media',
	downloadClient: {
		implementation: 'qbittorrent',
		name: 'qBittorrent',
		host: 'qbittorrent',
		port: 8080,
		webPort: 8080,
		username: 'admin',
		password: 'generated'
	},
	mediaServer: null
};

describe('readStackFile', () => {
	let config: string;

	beforeEach(async () => {
		config = await mkdtemp(join(tmpdir(), 'cinephage-stack-'));
		await mkdir(join(config, 'data'));
		vi.stubEnv('DATA_DIR', join(config, 'data'));
	});

	afterEach(async () => {
		vi.unstubAllEnvs();
		await rm(config, { recursive: true, force: true });
	});

	const write = (content: string) => writeFile(join(config, 'stack.json'), content);

	it('finds nothing on an install made without the installer', async () => {
		expect(await readStackFile()).toBeNull();
	});

	it('reads the file next to the data folder', async () => {
		await write(JSON.stringify(valid));
		expect(await readStackFile()).toMatchObject({
			mediaRoot: '/data/media',
			downloadClient: { host: 'qbittorrent', password: 'generated' }
		});
	});

	it.each([
		['broken JSON', '{'],
		['another version', JSON.stringify({ ...valid, version: 2 })],
		['a relative media folder', JSON.stringify({ ...valid, mediaRoot: 'media' })]
	])('ignores %s', async (_label, content) => {
		await write(content);
		expect(await readStackFile()).toBeNull();
	});
});

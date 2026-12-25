import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const manifest = JSON.parse(readFileSync('static/manifest.webmanifest', 'utf8'));

describe('manifest.webmanifest', () => {
	it('works under any base path', () => {
		const at = (path: string) => new URL(path, 'https://host/cinephage/manifest.webmanifest').href;
		expect(at(manifest.start_url)).toBe('https://host/cinephage/');
		expect(at(manifest.scope)).toBe('https://host/cinephage/');
		expect(at(manifest.icons[0].src)).toBe('https://host/cinephage/icon-192.png');
	});

	it('has the icons it names, at the sizes browsers ask for', () => {
		for (const { src, sizes } of manifest.icons) {
			const png = readFileSync(`static/${src}`);
			expect(`${png.readUInt32BE(16)}x${png.readUInt32BE(20)}`).toBe(sizes);
		}
		expect(manifest.icons.map((icon: { sizes: string }) => icon.sizes)).toEqual(
			expect.arrayContaining(['192x192', '512x512'])
		);
	});
});

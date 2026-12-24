import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import AdmZip from 'adm-zip';
import { SeasonPackCache } from './season-packs.js';

function zip(size = 10): Buffer {
	const archive = new AdmZip();
	archive.addFile('Show.S01E01.srt', Buffer.alloc(size, 'x'));
	return archive.toBuffer();
}

describe('SeasonPackCache', () => {
	beforeEach(() => {
		vi.useFakeTimers({ toFake: ['Date'] });
	});
	afterEach(() => vi.useRealTimers());

	const pass = (ms: number) => vi.setSystemTime(Date.now() + ms);

	it('downloads a pack once for all its episodes', async () => {
		const packs = new SeasonPackCache({ contentTtlMs: 1000 });
		const download = vi.fn(async () => zip());

		const [first, second] = await Promise.all([
			packs.load('p', download),
			packs.load('p', download)
		]);
		const third = await packs.load('p', download);

		expect(download).toHaveBeenCalledTimes(1);
		expect(second).toBe(first);
		expect(third).toBe(first);

		pass(1000);
		await packs.load('p', download);
		expect(download).toHaveBeenCalledTimes(2);
	});

	it('keeps neither a failure nor a plain subtitle', async () => {
		const packs = new SeasonPackCache();
		const download = vi
			.fn<() => Promise<Buffer>>()
			.mockRejectedValueOnce(new Error('Too many requests'))
			.mockResolvedValue(Buffer.from('1\n00:00:01,000 --> 00:00:02,000\nHi\n'));

		await expect(packs.load('p', download)).rejects.toThrow('Too many requests');
		await packs.load('p', download);
		await packs.load('p', download);
		expect(download).toHaveBeenCalledTimes(3);
	});

	it('drops the oldest archives above the size limit', async () => {
		const size = zip().length;
		const packs = new SeasonPackCache({ maxBytes: size * 2 });
		const download = vi.fn(async () => zip());

		for (const pack of ['a', 'b', 'c']) await packs.load(pack, download);
		await packs.load('c', download);
		await packs.load('b', download);
		expect(download).toHaveBeenCalledTimes(3);
		await packs.load('a', download);
		expect(download).toHaveBeenCalledTimes(4);
	});

	it('remembers for a while which episodes a pack lacks', () => {
		const packs = new SeasonPackCache({ lackingTtlMs: 1000 });
		packs.markLacking('p', '1x39');

		expect(packs.lacks('p', '1x39')).toBe(true);
		expect(packs.lacks('p', '1x38')).toBe(false);
		expect(packs.lacks('other', '1x39')).toBe(false);
		pass(1000);
		expect(packs.lacks('p', '1x39')).toBe(false);
	});
});

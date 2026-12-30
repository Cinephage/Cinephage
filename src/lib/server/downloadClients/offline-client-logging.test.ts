import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NZBGetClient } from './nzbget/NZBGetClient';
import { SABnzbdClient } from './sabnzbd/SABnzbdClient';

const logger = vi.hoisted(() => ({
	error: vi.fn(),
	warn: vi.fn(),
	info: vi.fn(),
	debug: vi.fn(),
	trace: vi.fn(),
	child: vi.fn()
}));
vi.mock('#lib/logging/index.js', () => ({ logger, createChildLogger: () => logger }));

const settings = { host: 'localhost', port: 8080, useSsl: false, apiKey: 'key' };

beforeEach(() => {
	logger.error.mockClear();
	logger.warn.mockClear();
	vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('fetch failed')));
});

describe('an offline client', () => {
	it.each([
		['SABnzbd', () => new SABnzbdClient(settings)],
		['NZBGet', () => new NZBGetClient(settings)]
	])('%s leaves the report of a failed poll to its caller', async (_name, create) => {
		await expect(create().getDownloads()).rejects.toThrow('fetch failed');

		expect(logger.error).not.toHaveBeenCalled();
		expect(logger.warn).not.toHaveBeenCalled();
	});

	it('NZBGet still logs an action that fails', async () => {
		await expect(new NZBGetClient(settings).pauseDownload('1')).rejects.toThrow('fetch failed');

		expect(logger.error).toHaveBeenCalledOnce();
	});
});

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { StackFile } from './stack-file.js';

const mocks = vi.hoisted(() => ({
	stack: null as unknown,
	clients: {
		getClients: vi.fn(),
		testClient: vi.fn(),
		createClient: vi.fn()
	},
	servers: {
		getServers: vi.fn(),
		testServerConfig: vi.fn(),
		createServer: vi.fn(),
		recordTestResult: vi.fn()
	},
	setUpJellyfin: vi.fn(),
	folders: [] as Array<{ name: string; path: string; mediaType: string }>
}));

vi.mock('./stack-file.js', () => ({ readStackFile: async () => mocks.stack }));
vi.mock('./jellyfin-setup.js', () => ({ setUpJellyfin: mocks.setUpJellyfin }));
vi.mock('#lib/server/downloadClients/DownloadClientManager.js', () => ({
	getDownloadClientManager: () => mocks.clients
}));
vi.mock('#lib/server/downloadClients/RootFolderService.js', () => ({
	getRootFolderService: () => ({ getFolders: async () => mocks.folders })
}));
vi.mock('#lib/server/notifications/mediabrowser/index.js', () => ({
	getMediaBrowserManager: () => mocks.servers
}));

const { connectStackDownloadClient, connectStackMediaServer } = await import('./stack-connect.js');

const stack: StackFile = {
	version: 1,
	mediaRoot: '/data/media',
	downloadClient: {
		implementation: 'sabnzbd',
		name: 'SABnzbd',
		host: 'sabnzbd',
		port: 8080,
		webPort: 8081,
		password: 'the-key'
	},
	mediaServer: {
		serverType: 'jellyfin',
		name: 'Jellyfin',
		url: 'http://jellyfin:8096',
		webPort: 8096,
		username: 'admin',
		password: 'generated'
	}
};

beforeEach(() => {
	vi.clearAllMocks();
	mocks.stack = stack;
	mocks.folders = [];
	mocks.clients.getClients.mockResolvedValue([]);
	mocks.servers.getServers.mockResolvedValue([]);
	mocks.servers.createServer.mockResolvedValue({ id: 'server' });
});

describe('connectStackDownloadClient', () => {
	it('waits for a program that is still starting, then adds it', async () => {
		mocks.clients.testClient
			.mockResolvedValueOnce({ success: false, error: 'ECONNREFUSED' })
			.mockResolvedValueOnce({ success: true });

		expect(await connectStackDownloadClient({ attempts: 3, delayMs: 1 })).toEqual({
			success: true
		});
		expect(mocks.clients.testClient).toHaveBeenLastCalledWith(
			expect.objectContaining({ apiKey: 'the-key' })
		);
		expect(mocks.clients.createClient).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({ implementation: 'sabnzbd', host: 'sabnzbd', port: 8080 })
		);
	});

	it('adds nothing when the program never answers', async () => {
		mocks.clients.testClient.mockResolvedValue({ success: false, error: 'ECONNREFUSED' });
		expect(await connectStackDownloadClient({ attempts: 2, delayMs: 1 })).toEqual({
			success: false,
			error: 'ECONNREFUSED'
		});
		expect(mocks.clients.createClient).not.toHaveBeenCalled();
	});

	it('does not add the same program twice', async () => {
		mocks.clients.getClients.mockResolvedValue([
			{ implementation: 'sabnzbd', host: 'sabnzbd', port: 8080 }
		]);
		expect(await connectStackDownloadClient()).toEqual({ success: true });
		expect(mocks.clients.createClient).not.toHaveBeenCalled();
	});
});

describe('connectStackMediaServer', () => {
	it('gives Jellyfin only the folders it can see, then adds it', async () => {
		mocks.folders = [
			{ name: 'Movies', path: '/data/media/movies', mediaType: 'movie' },
			{ name: 'Old', path: '/mnt/old', mediaType: 'movie' }
		];
		mocks.setUpJellyfin.mockResolvedValue({ success: true, apiKey: 'key' });
		mocks.servers.testServerConfig.mockResolvedValue({ success: true });

		expect(await connectStackMediaServer()).toEqual({ success: true });
		expect(mocks.setUpJellyfin.mock.calls[0][0].folders).toEqual([mocks.folders[0]]);
		expect(mocks.servers.createServer).toHaveBeenCalledWith({
			name: 'Jellyfin',
			serverType: 'jellyfin',
			host: 'http://jellyfin:8096',
			apiKey: 'key'
		});
	});

	it('passes on why Jellyfin could not be set up', async () => {
		mocks.setUpJellyfin.mockResolvedValue({ success: false, error: 'already-configured' });
		expect(await connectStackMediaServer()).toEqual({
			success: false,
			error: 'already-configured'
		});
		expect(mocks.servers.createServer).not.toHaveBeenCalled();
	});

	it('does not touch a Plex server', async () => {
		mocks.stack = { ...stack, mediaServer: { ...stack.mediaServer, serverType: 'plex' } };
		expect(await connectStackMediaServer()).toMatchObject({ success: false, error: 'failed' });
		expect(mocks.setUpJellyfin).not.toHaveBeenCalled();
	});
});

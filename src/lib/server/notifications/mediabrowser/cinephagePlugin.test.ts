import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MediaBrowserClient } from './MediaBrowserClient.js';
import type {
	CinephagePluginBuild,
	CinephagePluginVersion
} from '#lib/server/jellyfinPlugin/manifest.js';

const readPluginBuildMock = vi.fn<() => Promise<CinephagePluginBuild | null>>();
const ensureRemotePluginBuildMock = vi.fn<() => Promise<boolean>>();

vi.mock('#lib/server/jellyfinPlugin/manifest.js', async (importOriginal) => {
	const actual = await importOriginal<typeof import('#lib/server/jellyfinPlugin/manifest.js')>();
	return { ...actual, readPluginBuild: readPluginBuildMock };
});
vi.mock('#lib/server/jellyfinPlugin/remoteBuild.js', () => ({
	ensureRemotePluginBuild: ensureRemotePluginBuildMock
}));

const { getCinephagePluginStatus, installCinephagePlugin, selectCurrentPlugin } =
	await import('./cinephagePlugin.js');

function version(overrides: Partial<CinephagePluginVersion> = {}): CinephagePluginVersion {
	return {
		version: '0.2.1.0',
		targetAbi: '12.4.0.0',
		file: 'cinephage-jellyfin-0.2.1.0.zip',
		checksum: 'a'.repeat(32),
		timestamp: '2026-01-01T00:00:00Z',
		changelog: 'test',
		...overrides
	};
}

function build(versions: CinephagePluginVersion[]): CinephagePluginBuild {
	return {
		pkg: {
			guid: 'd912b3f3-fc4c-4c74-90e1-678616b8fe9f',
			name: 'Cinephage',
			description: 'd',
			overview: 'o',
			owner: 'Cinephage',
			category: 'General',
			versions
		},
		files: new Map(versions.map((v) => [v.file, `/fake/${v.file}`]))
	};
}

function fakeClient(serverVersion: string): MediaBrowserClient {
	return {
		getSystemInfo: vi.fn(async () => ({ version: serverVersion, productName: null })),
		getPlugins: vi.fn(async () => []),
		getRepositories: vi.fn(async () => []),
		setRepositories: vi.fn(async () => undefined),
		installPlugin: vi.fn(async () => undefined)
	} as unknown as MediaBrowserClient;
}

describe('plugin build resolution (lazy download)', () => {
	beforeEach(() => {
		readPluginBuildMock.mockReset();
		ensureRemotePluginBuildMock.mockReset();
	});

	afterEach(() => {
		vi.clearAllMocks();
	});

	it('does not attempt a download when a compatible build is already local', async () => {
		readPluginBuildMock.mockResolvedValue(build([version()]));

		const status = await getCinephagePluginStatus(fakeClient('12.4.0'));

		expect(status.bundled).toBe(true);
		expect(ensureRemotePluginBuildMock).not.toHaveBeenCalled();
	});

	it('downloads once when nothing local covers the server version, then re-reads the build', async () => {
		readPluginBuildMock.mockResolvedValueOnce(null).mockResolvedValueOnce(build([version()]));
		ensureRemotePluginBuildMock.mockResolvedValue(true);

		const status = await getCinephagePluginStatus(fakeClient('12.4.0'));

		expect(ensureRemotePluginBuildMock).toHaveBeenCalledTimes(1);
		expect(status.bundled).toBe(true);
	});

	it('reports "not bundled" when the download itself fails', async () => {
		readPluginBuildMock.mockResolvedValue(null);
		ensureRemotePluginBuildMock.mockResolvedValue(false);

		await expect(
			installCinephagePlugin(fakeClient('12.4.0'), 'http://x/manifest.json')
		).rejects.toThrow('This Cinephage build does not include the Jellyfin plugin package.');
	});
});

const GUID = 'd912b3f3fc4c4c7490e1678616b8fe9f';

function plugin(overrides: Partial<{ Id: string; Version: string; Status: string }> = {}) {
	return {
		Name: 'Cinephage',
		Version: '0.1.0.0',
		Description: 'test',
		Id: GUID,
		Status: 'Active',
		...overrides
	};
}

describe('selectCurrentPlugin', () => {
	it('picks the new version during an update, not the superseded one', () => {
		const plugins = [
			plugin({ Version: '0.1.0.0', Status: 'Superseded' }),
			plugin({ Version: '0.1.1.0', Status: 'Restart' })
		];

		expect(selectCurrentPlugin(plugins)?.Version).toBe('0.1.1.0');
		expect(selectCurrentPlugin(plugins)?.Status).toBe('Restart');
	});

	it('returns null when the plugin is not installed', () => {
		expect(selectCurrentPlugin([plugin({ Id: 'a'.repeat(32) })])).toBeNull();
		expect(selectCurrentPlugin([])).toBeNull();
	});
});

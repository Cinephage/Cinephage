/** Only an administrator may answer for the install. */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { InstallCountStatus } from '#lib/shared/install-count.js';

const mocks = vi.hoisted(() => ({
	setInstallCountEnabled: vi.fn(),
	getInstallCountStatus: vi.fn()
}));
vi.mock('#lib/server/install-count/InstallCountService.js', () => mocks);

const { PUT } = await import('./+server.js');

const status: InstallCountStatus = {
	enabled: false,
	payload: {
		schema_version: 1,
		report_id: '11111111-2222-4333-8444-555555555555',
		version: '0.19.0',
		install: 'docker',
		age: '0-1w',
		platform: 'linux',
		arch: 'x64',
		system: {
			distro: 'debian',
			os_version: '13',
			kernel: '6.18',
			cpu_model: 'AMD Ryzen 9 7950X 16-Core Processor',
			cores: 16,
			memory_gb: 32,
			gpu: ['nvidia']
		},
		features: {
			cinephage_network: false,
			indexers: false,
			download_clients: false,
			media_servers: { jellyfin: false, plex: false, emby: false },
			subtitles: false,
			notifications: false,
			live_tv: false,
			music: false
		}
	},
	lastSentAt: null
};

async function answer(user: unknown, body: unknown = { enabled: true }) {
	const request = new Request('http://localhost/api/system/install-count', {
		method: 'PUT',
		body: JSON.stringify(body)
	});
	const locals = { user, session: user ? {} : null };
	const response = await PUT({ locals, request } as never);
	return { status: response.status, body: await response.json() };
}

describe('install count API', () => {
	beforeEach(() => {
		mocks.setInstallCountEnabled.mockReset().mockResolvedValue(undefined);
		mocks.getInstallCountStatus.mockReset().mockResolvedValue(status);
	});

	it('refuses anyone but an administrator', async () => {
		expect((await answer(null)).status).toBe(401);
		expect((await answer({ id: 'u', role: 'user' })).status).toBe(403);
		expect(mocks.setInstallCountEnabled).not.toHaveBeenCalled();
	});

	it('saves the answer of an administrator and returns the fresh status', async () => {
		const result = await answer({ id: 'a', role: 'admin' }, { enabled: false });
		expect(result.status).toBe(200);
		expect(result.body).toEqual({ success: true, status });
		expect(mocks.setInstallCountEnabled).toHaveBeenCalledWith(false);
	});
});

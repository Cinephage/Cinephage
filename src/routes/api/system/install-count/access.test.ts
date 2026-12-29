/** Only an administrator may answer for the install. */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { InstallCountStatus } from '#lib/shared/install-count.js';

const mocks = vi.hoisted(() => ({
	setInstallCountEnabled: vi.fn(),
	setInstallCountOmitted: vi.fn(),
	getInstallCountStatus: vi.fn()
}));
vi.mock('#lib/server/install-count/InstallCountService.js', () => mocks);

const { GET, PUT } = await import('./+server.js');

const status: InstallCountStatus = {
	enabled: false,
	payload: {
		schema_version: 1,
		report_id: '11111111-2222-4333-8444-555555555555',
		install_id: '22222222-3333-4444-8555-666666666666',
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
			gpu: [
				{
					vendor: 'nvidia',
					model: 'NVIDIA GeForce RTX 4070 SUPER',
					encoder: 'nvenc',
					works: true,
					tonemap: false
				}
			]
		},
		runtime: {
			node: 'v22.11.0',
			ffmpeg: '7.1.2',
			database_schema_version: 238
		},
		playback: {
			transcode_acceleration: 'auto',
			hardware_decode: true,
			hardware_tonemap: true,
			adaptive_bitrate: 'auto'
		},
		features: {
			cinephage_network: false,
			indexers: false,
			download_clients: [],
			media_servers: { jellyfin: false, plex: false, emby: false },
			subtitles: [],
			notifications: [],
			live_tv: [],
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
		mocks.setInstallCountOmitted.mockReset().mockResolvedValue(undefined);
		mocks.getInstallCountStatus.mockReset().mockResolvedValue(status);
	});

	it('refuses anyone but an administrator', async () => {
		expect((await answer(null)).status).toBe(401);
		expect((await answer({ id: 'u', role: 'user' })).status).toBe(403);
		expect(mocks.setInstallCountEnabled).not.toHaveBeenCalled();
		expect(mocks.setInstallCountOmitted).not.toHaveBeenCalled();
	});

	it('shows the report to an administrator only', async () => {
		const read = (user: unknown) => GET({ locals: { user, session: user ? {} : null } } as never);
		expect((await read(null)).status).toBe(401);
		expect((await read({ id: 'u', role: 'user' })).status).toBe(403);
		expect(mocks.getInstallCountStatus).not.toHaveBeenCalled();

		const response = await read({ id: 'a', role: 'admin' });
		expect(await response.json()).toEqual({ success: true, status });
	});

	it('saves the answer of an administrator and returns the fresh status', async () => {
		const result = await answer({ id: 'a', role: 'admin' }, { enabled: false });
		expect(result.status).toBe(200);
		expect(result.body).toEqual({ success: true, status });
		expect(mocks.setInstallCountEnabled).toHaveBeenCalledWith(false);
	});

	it('saves omitted rows and rejects unknown field names', async () => {
		const result = await answer(
			{ id: 'a', role: 'admin' },
			{ omitted: ['system.gpu', 'features.subtitles'] }
		);
		expect(result.status).toBe(200);
		expect(mocks.setInstallCountOmitted).toHaveBeenCalledWith(['system.gpu', 'features.subtitles']);

		await expect(
			answer({ id: 'a', role: 'admin' }, { omitted: ['system.hostname'] })
		).rejects.toThrow('Validation failed');
		expect(mocks.setInstallCountOmitted).toHaveBeenCalledTimes(1);
	});
});

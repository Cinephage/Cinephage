/** Only an administrator may change what the telemetry message includes. */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { InstallCountStatus } from '#lib/shared/install-count.js';

const mocks = vi.hoisted(() => ({
	setInstallCountSections: vi.fn(),
	getInstallCountStatus: vi.fn()
}));
vi.mock('#lib/server/install-count/InstallCountService.js', () => mocks);

const { PUT } = await import('./+server.js');

const status: InstallCountStatus = {
	enabled: true,
	payload: {
		schema_version: 1,
		report_id: '11111111-2222-4333-8444-555555555555',
		version: '0.19.0',
		install: 'docker',
		age: '0-1w',
		platform: 'linux',
		arch: 'x64'
	},
	lastSentAt: null,
	idEnabled: false,
	sections: { users: true, libraries: false, catalog: true, features: true, activity: true }
};

async function submit(user: unknown, body: unknown = { libraries: false }) {
	const request = new Request('http://localhost/api/system/install-count/sections', {
		method: 'PUT',
		body: JSON.stringify(body)
	});
	const locals = { user, session: user ? {} : null };
	const response = await PUT({ locals, request } as never);
	return { status: response.status, body: await response.json() };
}

describe('telemetry sections API', () => {
	beforeEach(() => {
		mocks.setInstallCountSections.mockReset().mockResolvedValue(undefined);
		mocks.getInstallCountStatus.mockReset().mockResolvedValue(status);
	});

	it('refuses anyone but an administrator', async () => {
		expect((await submit(null)).status).toBe(401);
		expect((await submit({ id: 'u', role: 'user' })).status).toBe(403);
		expect(mocks.setInstallCountSections).not.toHaveBeenCalled();
	});

	it('saves one section and returns the fresh status', async () => {
		const result = await submit({ id: 'a', role: 'admin' }, { libraries: false });
		expect(result.status).toBe(200);
		expect(result.body).toEqual({ success: true, status });
		expect(mocks.setInstallCountSections).toHaveBeenCalledWith({ libraries: false });
	});
});

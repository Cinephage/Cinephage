/** Only an administrator may turn on the installation ID. */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { InstallCountStatus } from '#lib/shared/install-count.js';

const mocks = vi.hoisted(() => ({
	getInstallCountStatus: vi.fn(),
	setInstallCountIdEnabled: vi.fn()
}));

vi.mock('#lib/server/install-count/InstallCountService.js', () => ({
	getInstallCountStatus: mocks.getInstallCountStatus,
	setInstallCountIdEnabled: mocks.setInstallCountIdEnabled
}));

const { InstallCountOptionError } = await import('#lib/server/install-count/errors.js');
const { PUT } = await import('./+server.js');

const status: InstallCountStatus = {
	enabled: true,
	payload: { version: '0.19.0', install: 'docker', age: '0-1w' },
	lastSentAt: null,
	idEnabled: false
};

async function submit(user: unknown, body: unknown = { idEnabled: true }) {
	const request = new Request('http://localhost/api/system/install-count/id', {
		method: 'PUT',
		body: JSON.stringify(body)
	});
	const locals = { user, session: user ? {} : null };
	const response = await PUT({ locals, request } as never);
	return { status: response.status, body: await response.json() };
}

describe('install count ID API', () => {
	beforeEach(() => {
		mocks.getInstallCountStatus.mockReset().mockResolvedValue(status);
		mocks.setInstallCountIdEnabled.mockReset().mockResolvedValue(undefined);
	});

	it('refuses anyone but an administrator', async () => {
		expect((await submit(null)).status).toBe(401);
		expect((await submit({ id: 'u', role: 'user' })).status).toBe(403);
		expect(mocks.setInstallCountIdEnabled).not.toHaveBeenCalled();
	});

	it('turns the installation ID on or off and returns the fresh status', async () => {
		const result = await submit({ id: 'a', role: 'admin' }, { idEnabled: true });
		expect(result.status).toBe(200);
		expect(result.body).toEqual({ success: true, status });
		expect(mocks.setInstallCountIdEnabled).toHaveBeenCalledWith(true);
	});

	it('surfaces a refused change with its code', async () => {
		mocks.setInstallCountIdEnabled.mockRejectedValueOnce(
			new InstallCountOptionError('count_not_enabled', 'Enable the weekly count first')
		);
		const result = await submit({ id: 'a', role: 'admin' }, { idEnabled: true });
		expect(result.status).toBe(409);
		expect(result.body).toEqual({
			success: false,
			error: 'Enable the weekly count first',
			code: 'count_not_enabled'
		});
	});
});

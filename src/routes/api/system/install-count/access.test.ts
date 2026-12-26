/** Only an administrator may answer for the install. */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const setInstallCountEnabled = vi.hoisted(() => vi.fn());
vi.mock('#lib/server/install-count/InstallCountService.js', () => ({ setInstallCountEnabled }));

const { PUT } = await import('./+server.js');

async function answer(user: unknown, body: unknown = { enabled: true }) {
	const request = new Request('http://localhost/api/system/install-count', {
		method: 'PUT',
		body: JSON.stringify(body)
	});
	const locals = { user, session: user ? {} : null };
	return (await PUT({ locals, request } as never)).status;
}

describe('install count API', () => {
	beforeEach(() => setInstallCountEnabled.mockReset());

	it('refuses anyone but an administrator', async () => {
		expect(await answer(null)).toBe(401);
		expect(await answer({ id: 'u', role: 'user' })).toBe(403);
		expect(setInstallCountEnabled).not.toHaveBeenCalled();
	});

	it('saves the answer of an administrator', async () => {
		expect(await answer({ id: 'a', role: 'admin' }, { enabled: false })).toBe(200);
		expect(setInstallCountEnabled).toHaveBeenCalledWith(false);
	});
});

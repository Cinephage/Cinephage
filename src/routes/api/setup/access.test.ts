/** Only an administrator may read or change the setup of the install. */
import { describe, expect, it, vi } from 'vitest';

vi.mock('#lib/server/setup/setup-overview.js', () => ({ getSetupOverview: vi.fn() }));
vi.mock('#lib/server/setup/setup-checks.js', () => ({ runSetupChecks: vi.fn() }));
vi.mock('#lib/server/setup/setup-state.js', () => ({
	saveSetupState: vi.fn(),
	setupStateSchema: {}
}));
vi.mock('#lib/server/setup/stack-connect.js', () => ({
	connectStackDownloadClient: vi.fn(),
	connectStackMediaServer: vi.fn()
}));
vi.mock('#lib/server/setup/media-folders.js', () => ({ createFolders: vi.fn() }));
vi.mock('#lib/server/setup/metadata-key.js', () => ({ checkMetadataKey: vi.fn() }));

const handlers = {
	'GET /api/setup': (await import('./+server.js')).GET,
	'PUT /api/setup': (await import('./+server.js')).PUT,
	'GET checks': (await import('./checks/+server.js')).GET,
	'POST folders': (await import('./folders/+server.js')).POST,
	'POST download-client': (await import('./download-client/+server.js')).POST,
	'POST media-server': (await import('./media-server/+server.js')).POST,
	'POST metadata': (await import('./metadata/+server.js')).POST
};

describe('setup API access', () => {
	it.each(Object.entries(handlers))('%s refuses anyone but an administrator', async (_, handle) => {
		const call = async (user: unknown) => {
			const locals = { user, session: user ? {} : null };
			const event = { locals, request: new Request('http://localhost/api/setup') };
			return (await handle(event as never)).status;
		};
		expect(await call(null)).toBe(401);
		expect(await call({ id: 'u', role: 'user' })).toBe(403);
	});
});

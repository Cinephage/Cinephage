/**
 * Concurrent logins to one indexer must share a single login attempt.
 *
 * A multi-title search fans out over the same indexer instance, so two searches
 * can need a session in the same millisecond. Two logins to one host race each
 * other: measured against RuTracker's cold login, the tracker cleared the
 * challenge for neither browser and both searches failed - only a later retry
 * worked. The invariant is that the second caller waits for the login already
 * running instead of starting its own.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { IndexerRecord } from '#lib/server/db/schema.js';
import { yamlDefinitionSchema } from '../schema/yamlDefinition';

const { loginMock, fakeAuth } = vi.hoisted(() => {
	const loginMock = vi.fn();
	return {
		loginMock,
		fakeAuth: {
			requiresAuth: () => true,
			loadCookies: async () => false,
			getCookies: () => ({}),
			saveCookies: async () => {},
			checkLoginNeeded: () => false,
			login: loginMock
		}
	};
});

vi.mock('../auth/AuthManager', async (importOriginal) => ({
	...(await importOriginal<typeof import('../auth/AuthManager')>()),
	createAuthManager: () => fakeAuth
}));

vi.mock('../status', () => ({
	getPersistentStatusTracker: () => ({ initialize: vi.fn() })
}));

const { UnifiedIndexer } = await import('./UnifiedIndexer');

const definition = yamlDefinitionSchema.parse({
	id: 'rutracker',
	name: 'RuTracker.org',
	protocol: 'torrent',
	links: ['https://rutracker.org'],
	caps: {},
	search: {
		paths: [{ path: '/forum/tracker.php', method: 'get' }],
		inputs: { nm: '{{ .Keywords }}' },
		rows: { selector: 'table#tor-tbl tbody tr:has(a.tr-dl)' },
		fields: { title: { selector: 'td.t-title-col div.t-title a.tLink' } }
	},
	login: {
		method: 'form',
		path: '/forum/login.php',
		inputs: { login_username: '{{ .Config.username }}', login_password: '{{ .Config.password }}' }
	}
});

function createIndexer(): InstanceType<typeof UnifiedIndexer> {
	const record: IndexerRecord = {
		id: crypto.randomUUID(),
		name: 'RuTracker.org',
		definitionId: 'rutracker',
		baseUrl: 'https://rutracker.org',
		isBuiltIn: true,
		enabled: true,
		upstreamEnabled: null,
		orphaned: false,
		alternateUrls: null,
		priority: 25,
		enableAutomaticSearch: true,
		enableInteractiveSearch: true,
		enableReleaseFeed: true,
		settings: { username: 'user', password: 'pass' },
		protocolSettings: null,
		cachedCategories: null,
		additionalCategories: null,
		rateLimitPerMinute: null,
		dailyRequestLimit: null,
		dailyGrabLimit: null,
		createdAt: null,
		updatedAt: null
	};
	return new UnifiedIndexer({
		record,
		definition,
		settings: { username: 'user', password: 'pass' }
	});
}

/**
 * `ensureLoggedIn` is private: the shared-login invariant only exists inside it,
 * so the test reaches it rather than driving a whole search.
 */
function ensureLoggedIn(indexer: InstanceType<typeof UnifiedIndexer>): Promise<void> {
	return (
		indexer as unknown as { ensureLoggedIn(force?: boolean): Promise<void> }
	).ensureLoggedIn();
}

describe('concurrent login', () => {
	beforeEach(() => {
		loginMock.mockReset();
	});

	it('runs one login for two callers that need a session at the same time', async () => {
		let release: (() => void) | undefined;
		loginMock.mockImplementation(
			() =>
				new Promise((resolve) => {
					release = () => resolve({ success: true, cookies: { bb_session: 'session' } });
				})
		);

		const indexer = createIndexer();
		const first = ensureLoggedIn(indexer);
		// One turn of the event loop: the first caller reaches the login and
		// parks there, so the second one has something to join.
		await Promise.resolve();
		const second = ensureLoggedIn(indexer);

		expect(loginMock).toHaveBeenCalledTimes(1);
		release?.();
		await Promise.all([first, second]);
		expect(loginMock).toHaveBeenCalledTimes(1);
	});

	it('does not log in again once the shared login has succeeded', async () => {
		loginMock.mockResolvedValue({ success: true, cookies: { bb_session: 'session' } });

		const indexer = createIndexer();
		await ensureLoggedIn(indexer);
		await ensureLoggedIn(indexer);

		expect(loginMock).toHaveBeenCalledTimes(1);
	});

	it('checks an API key once when the site sets no cookie', async () => {
		loginMock.mockResolvedValue({ success: true, cookies: {} });

		const indexer = createIndexer();
		await ensureLoggedIn(indexer);
		await ensureLoggedIn(indexer);

		expect(loginMock).toHaveBeenCalledTimes(1);
	});

	it('runs a fresh login after the shared one failed', async () => {
		loginMock.mockResolvedValueOnce({ success: false, cookies: {}, error: 'challenge' });
		loginMock.mockResolvedValueOnce({ success: true, cookies: { bb_session: 'session' } });

		const indexer = createIndexer();
		await expect(ensureLoggedIn(indexer)).rejects.toThrow('Login failed: challenge');
		await expect(ensureLoggedIn(indexer)).resolves.toBeUndefined();
		expect(loginMock).toHaveBeenCalledTimes(2);
	});
});

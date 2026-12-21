/**
 * Live TV account health_issue notification, fed by EPG sync outcomes.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';

vi.mock('#lib/server/db/index.js', () => ({ db: {} }));
vi.mock('../providers', () => ({ getProvider: vi.fn() }));

const publishHealthIssue = vi.fn();
vi.mock('#lib/server/notifications/core/app-events.js', () => ({
	publishHealthIssue: (...args: unknown[]) => publishHealthIssue(...args)
}));

const { trackLiveTvAccountEpgHealth, resetLiveTvAccountHealthLatch } = await import('./EpgService');

const account = { id: 'acc-1', name: 'My IPTV', lastEpgSyncAt: null, lastEpgSyncError: null };

describe('trackLiveTvAccountEpgHealth', () => {
	beforeEach(() => {
		resetLiveTvAccountHealthLatch();
		publishHealthIssue.mockClear();
	});

	it('notifies once when EPG syncs start failing, and again only after a success', () => {
		trackLiveTvAccountEpgHealth(account, false, 'HTTP 403');
		trackLiveTvAccountEpgHealth(account, false, 'HTTP 403');
		expect(publishHealthIssue).toHaveBeenCalledTimes(1);
		expect(publishHealthIssue).toHaveBeenCalledWith({
			source: 'livetv_account',
			name: 'My IPTV',
			message: 'EPG sync failed: HTTP 403'
		});

		trackLiveTvAccountEpgHealth(account, true);
		trackLiveTvAccountEpgHealth(account, false);
		expect(publishHealthIssue).toHaveBeenCalledTimes(2);
		expect(publishHealthIssue).toHaveBeenLastCalledWith(
			expect.objectContaining({ message: 'EPG sync failed' })
		);
	});

	it('does not re-alert after a restart when the stored sync had already failed', () => {
		trackLiveTvAccountEpgHealth(
			{ ...account, lastEpgSyncAt: '2026-12-20T10:00:00.000Z', lastEpgSyncError: 'HTTP 403' },
			false,
			'HTTP 403'
		);
		expect(publishHealthIssue).not.toHaveBeenCalled();
	});
});

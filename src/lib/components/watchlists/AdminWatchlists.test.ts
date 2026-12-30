// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import AdminWatchlists from './AdminWatchlists.svelte';
import type { WatchlistAccount } from '#lib/shared/watchlists.js';

const api = vi.hoisted(() => ({
	getUserWatchlists: vi.fn(),
	updateUserWatchlist: vi.fn()
}));
vi.mock('#lib/api/watchlists.js', () => api);
const toasts = vi.hoisted(() => ({ error: vi.fn() }));
vi.mock('#lib/stores/toast.svelte.js', () => ({ toasts }));
vi.mock('$app/paths', () => ({ resolve: (path: string) => path }));

const account: WatchlistAccount = {
	id: 'link-1',
	provider: 'plex',
	username: 'account.example',
	enabled: false,
	requestMovies: true,
	requestSeries: false,
	lastSyncedAt: null,
	lastIssue: 'quota',
	requestedCount: 0,
	existingCount: 3
};

const toggle = () => screen.findByRole('checkbox', { name: /follow the plex watchlist/i });

describe('watchlists of a user, for an admin', () => {
	beforeEach(() => {
		vi.resetAllMocks();
		// As from the server: new objects with every answer.
		api.getUserWatchlists.mockImplementation(async () => ({ accounts: [{ ...account }] }));
		api.updateUserWatchlist.mockResolvedValue({ success: true });
	});
	afterEach(() => cleanup());

	it('shows each link with its state and switches, and nothing to ask for the backlog', async () => {
		render(AdminWatchlists, { userId: 'u1' });

		expect(((await toggle()) as HTMLInputElement).checked).toBe(false);
		expect(screen.getByText('account.example')).toBeTruthy();
		expect(screen.getByText('Not read yet')).toBeTruthy();
		expect(screen.getByText(/this user's request limit is reached/i)).toBeTruthy();
		expect((screen.getByLabelText('Movies') as HTMLInputElement).checked).toBe(true);
		expect((screen.getByLabelText('TV Shows') as HTMLInputElement).checked).toBe(false);
		expect(screen.queryByRole('button')).toBeNull();
		expect(api.getUserWatchlists).toHaveBeenCalledWith('u1');
	});

	it('says when nothing is linked', async () => {
		api.getUserWatchlists.mockResolvedValue({ accounts: [] });
		render(AdminWatchlists, { userId: 'u1' });

		expect(await screen.findByText(/has not linked a watchlist/i)).toBeTruthy();
		expect(screen.queryByRole('checkbox')).toBeNull();
	});

	it.each([
		[() => toggle(), { enabled: true }],
		[async () => screen.getByLabelText('Movies'), { requestMovies: false }],
		[async () => screen.getByLabelText('TV Shows'), { requestSeries: true }]
	])('sends a switch to the server and reads the links again', async (find, changes) => {
		render(AdminWatchlists, { userId: 'u1' });
		await toggle();

		await fireEvent.click(await find());

		expect(api.updateUserWatchlist).toHaveBeenCalledWith('u1', 'link-1', changes);
		await waitFor(() => expect(api.getUserWatchlists).toHaveBeenCalledTimes(2));
	});

	it('says that the links could not be loaded, and loads them again when asked', async () => {
		api.getUserWatchlists.mockRejectedValueOnce(new Error('Server not reachable'));
		render(AdminWatchlists, { userId: 'u1' });

		expect(await screen.findByText('Server not reachable')).toBeTruthy();
		expect(screen.queryByText(/loading/i)).toBeNull();
		await fireEvent.click(screen.getByRole('button', { name: 'Retry' }));

		expect(await toggle()).toBeTruthy();
		expect(screen.queryByText('Server not reachable')).toBeNull();
	});

	it('shows why a change was refused, and the state of the server', async () => {
		api.updateUserWatchlist.mockRejectedValue(new Error('Watchlist not found'));
		render(AdminWatchlists, { userId: 'u1' });

		await fireEvent.click(await toggle());

		await waitFor(() => expect(toasts.error).toHaveBeenCalledWith('Watchlist not found'));
		await waitFor(async () => expect(((await toggle()) as HTMLInputElement).checked).toBe(false));
	});
});

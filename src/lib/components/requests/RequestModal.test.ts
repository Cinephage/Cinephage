// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import RequestModal from './RequestModal.svelte';
import * as m from '#lib/paraglide/messages.js';
import { getTmdb } from '#lib/api/discover.js';

const api = vi.hoisted(() => ({
	createRequest: vi.fn(),
	getRequestCounts: vi.fn(),
	getRequestMediaStatus: vi.fn()
}));
vi.mock('#lib/api/requests.js', () => api);
vi.mock('#lib/api/discover.js', () => ({ getTmdb: vi.fn() }));
vi.mock('$app/paths', () => ({ resolve: (path: string) => path }));
vi.mock('#lib/stores/toast.svelte.js', () => ({
	toasts: { success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn() }
}));

const quota = { days: null, limit: null, used: 0, remaining: null, restricted: false };
const profile = (id: string, maxResolution: string | null) => ({
	id,
	name: id.toUpperCase(),
	description: null,
	minResolution: null,
	maxResolution,
	isDefault: false
});

function open(offered: Record<string, unknown>) {
	api.getRequestCounts.mockResolvedValue({
		counts: {},
		quota: { movie: quota, tv: quota, music: quota },
		...offered
	});
	render(RequestModal, {
		open: true,
		mediaType: 'movie',
		tmdbId: 42,
		title: 'Alien',
		onClose: () => {}
	});
}
const options = () =>
	[...screen.getByLabelText<HTMLSelectElement>('Resolution').options].map(({ value }) => value);
const submit = () => fireEvent.click(screen.getByRole('button', { name: 'Request movie' }));

describe('request dialog', () => {
	beforeEach(() => {
		vi.resetAllMocks();
		api.getRequestMediaStatus.mockResolvedValue({ activeScopes: [], availableEpisodes: [] });
		api.createRequest.mockResolvedValue({ request: { status: 'pending' } });
	});
	afterEach(() => cleanup());

	it('offers the resolutions that go with the profile, and sends the one picked', async () => {
		open({
			selectableProfiles: [profile('hd', '1080p')],
			selectableResolutions: ['2160p', '1080p']
		});
		const resolution = await screen.findByLabelText<HTMLSelectElement>('Resolution');
		expect(options()).toEqual(['', '2160p', '1080p']);
		await fireEvent.change(resolution, { target: { value: '2160p' } });

		await fireEvent.change(screen.getByLabelText('Quality profile'), { target: { value: 'hd' } });
		expect(options()).toEqual(['', '1080p']);
		expect(resolution.value).toBe('');

		await fireEvent.change(resolution, { target: { value: '1080p' } });
		await submit();
		await waitFor(() =>
			expect(api.createRequest).toHaveBeenCalledWith(
				expect.objectContaining({ scoringProfileId: 'hd', desiredResolution: '1080p' })
			)
		);
	});

	it('names the ceiling for a title that is not in the library', async () => {
		open({ maxResolution: '1080p' });

		expect(await screen.findByText('Up to 1080p')).toBeTruthy();
	});

	it('does not ask for a resolution when the admin offers none', async () => {
		open({ selectableProfiles: [profile('hd', null)], selectableResolutions: [] });

		await screen.findByLabelText('Quality profile');
		expect(screen.queryByLabelText('Resolution')).toBeNull();
	});
});

// The season picker locks what cannot be requested and says why; "select all"
// takes only the rest.
const checkbox = (number: number) =>
	screen.getByRole<HTMLInputElement>('checkbox', { name: m.requests_seasonNumber({ number }) });

async function openSeasons() {
	render(RequestModal, {
		open: true,
		mediaType: 'tv',
		tmdbId: 77,
		title: 'Test Show',
		onClose: () => {}
	});
	await screen.findByRole('checkbox', { name: m.requests_seasonNumber({ number: 5 }) });
}

describe('request dialog season locks', () => {
	beforeEach(() => {
		vi.resetAllMocks();
		api.getRequestCounts.mockResolvedValue({
			counts: {},
			quota: { movie: quota, tv: quota, music: quota },
			selectableProfiles: []
		});
		api.getRequestMediaStatus.mockResolvedValue({
			inLibrary: true,
			activeScopes: [
				{ seasons: [3], episodes: [] },
				{ seasons: [], episodes: [{ seasonNumber: 4, episodeNumber: 1 }] }
			],
			availableEpisodes: ['1x1', '1x2'],
			monitoredEpisodes: ['2x1', '2x2'],
			completeSeasons: [1],
			monitoredSeasons: [2]
		});
		api.createRequest.mockResolvedValue({ status: 'pending' });
		vi.mocked(getTmdb).mockResolvedValue({
			seasons: [1, 2, 3, 4, 5].map((season_number) => ({ season_number, episode_count: 2 }))
		} as never);
	});
	afterEach(() => cleanup());

	it('locks complete, monitored and requested seasons with their reason', async () => {
		await openSeasons();

		expect([1, 2, 3, 4, 5].map((n) => checkbox(n).disabled)).toEqual([
			true,
			true,
			true,
			true,
			false
		]);
		const reason = (number: number) => checkbox(number).parentElement?.textContent;
		expect(reason(1)).toContain(`(${m.requests_lockedAvailable()})`);
		expect(reason(2)).toContain(`(${m.requests_lockedMonitored()})`);
		expect(reason(3)).toContain(`(${m.requests_lockedRequested()})`);
		expect(reason(4)).toContain(`(${m.requests_lockedRequested()})`);
		expect(reason(5)).not.toContain('(');
	});

	it('offers no quality choice for a title in the library, which approval would ignore', async () => {
		api.getRequestCounts.mockResolvedValue({
			counts: {},
			quota: { movie: quota, tv: quota, music: quota },
			selectableProfiles: [profile('hd', null)],
			selectableResolutions: ['1080p'],
			maxResolution: '1080p'
		});
		await openSeasons();

		expect(screen.queryByLabelText('Quality profile')).toBeNull();
		expect(screen.queryByLabelText('Resolution')).toBeNull();
		expect(screen.queryByText('Up to 1080p')).toBeNull();
	});

	it('selects and submits only the open season on "select all"', async () => {
		await openSeasons();

		await fireEvent.click(screen.getByRole('button', { name: m.requests_selectAllSeasons() }));
		await fireEvent.click(
			screen.getByRole('button', { name: m.requests_requestSeasons({ count: 1 }) })
		);

		await waitFor(() =>
			expect(api.createRequest).toHaveBeenCalledWith(
				expect.objectContaining({ mediaType: 'series', seasons: [5] })
			)
		);
	});
});

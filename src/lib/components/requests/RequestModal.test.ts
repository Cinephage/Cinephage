// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import RequestModal from './RequestModal.svelte';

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

	it('does not ask for a resolution when the admin offers none', async () => {
		open({ selectableProfiles: [profile('hd', null)], selectableResolutions: [] });

		await screen.findByLabelText('Quality profile');
		expect(screen.queryByLabelText('Resolution')).toBeNull();
	});
});

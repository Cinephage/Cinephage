import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/svelte';
import * as m from '#lib/paraglide/messages.js';

const { getHeldReleases, grabHeldRelease, removeHeldRelease, toasts } = vi.hoisted(() => ({
	getHeldReleases: vi.fn(),
	grabHeldRelease: vi.fn(),
	removeHeldRelease: vi.fn(),
	toasts: { success: vi.fn(), error: vi.fn() }
}));
vi.mock('#lib/api/monitoring.js', () => ({ getHeldReleases, grabHeldRelease, removeHeldRelease }));
vi.mock('#lib/stores/toast.svelte.js', () => ({ toasts }));

import HeldReleasesCard from './HeldReleasesCard.svelte';

const release = (id: string, hours = 2) => ({
	id,
	title: `Release.${id}`,
	movieId: 'film',
	seriesId: null,
	mediaTitle: 'Film',
	score: 10,
	size: 1024,
	protocol: 'torrent',
	resolution: '1080p',
	indexerName: 'Indexer',
	processAt: new Date(Date.now() + hours * 3_600_000 + 30_000).toISOString()
});
const holds = (...releases: ReturnType<typeof release>[]) =>
	getHeldReleases.mockResolvedValue({ success: true, releases });

describe('HeldReleasesCard', () => {
	afterEach(cleanup);
	beforeEach(() => {
		vi.clearAllMocks();
		grabHeldRelease.mockResolvedValue({ success: true });
		removeHeldRelease.mockResolvedValue({ success: true });
	});

	it('takes no room when nothing is held', async () => {
		holds();
		render(HeldReleasesCard);
		await waitFor(() => expect(getHeldReleases).toHaveBeenCalled());
		expect(screen.queryByText(m.heldReleases_title())).toBeNull();
	});

	it('tells how long each release still waits', async () => {
		holds(release('late', -1), release('soon'));
		render(HeldReleasesCard);
		expect(await screen.findByText(m.heldReleases_due())).toBeTruthy();
		expect(screen.getByText(m.heldReleases_remaining({ duration: '2h' }))).toBeTruthy();
	});

	it('names the title only where several are listed', async () => {
		holds(release('one'));
		render(HeldReleasesCard, { props: { movieId: 'film' } });
		await screen.findByText('Release.one');
		expect(getHeldReleases).toHaveBeenCalledWith({ movieId: 'film', seriesId: undefined });
		expect(screen.queryByRole('link', { name: 'Film' })).toBeNull();
	});

	it('shows a long list on demand', async () => {
		holds(...['1', '2', '3', '4', '5', '6'].map((id) => release(id)));
		render(HeldReleasesCard);
		await screen.findByText('Release.1');
		expect(screen.queryByText('Release.6')).toBeNull();
		screen.getByText(m.heldReleases_showAll({ count: 6 })).click();
		expect(await screen.findByText('Release.6')).toBeTruthy();
	});

	it('grabs a release and reads the list again', async () => {
		holds(release('one'));
		render(HeldReleasesCard);
		const button = await screen.findByText(m.heldReleases_grab());
		holds();
		button.click();
		await waitFor(() => expect(screen.queryByText('Release.one')).toBeNull());
		expect(grabHeldRelease).toHaveBeenCalledWith('one');
		expect(toasts.success).toHaveBeenCalledOnce();
	});

	it('gives the reason when a release cannot be grabbed, and keeps it', async () => {
		holds(release('one'));
		grabHeldRelease.mockRejectedValue(new Error('Not an upgrade'));
		render(HeldReleasesCard);
		(await screen.findByText(m.heldReleases_grab())).click();
		await waitFor(() =>
			expect(toasts.error).toHaveBeenCalledWith(m.heldReleases_grabFailed(), {
				description: 'Not an upgrade'
			})
		);
		expect(screen.getByText('Release.one')).toBeTruthy();
	});

	it('asks before it removes a release, and blocks it only when told to', async () => {
		holds(release('one'));
		render(HeldReleasesCard);
		(await screen.findByText(m.action_remove())).click();
		const checkbox = await screen.findByRole('checkbox');
		expect(removeHeldRelease).not.toHaveBeenCalled();
		checkbox.click();
		screen.getAllByText(m.action_remove()).at(-1)!.click();
		await waitFor(() => expect(removeHeldRelease).toHaveBeenCalledWith('one', { blocklist: true }));
	});
});

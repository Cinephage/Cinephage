// @vitest-environment jsdom
/**
 * The request action on a title that is in the library: offered to viewers
 * while something is requestable, never to admins.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/svelte';

vi.mock('$app/navigation', () => ({ refreshAll: vi.fn() }));
vi.mock('$app/state', () => ({ page: { data: {}, url: new URL('http://localhost/') } }));
vi.mock('#lib/api/requests.js', () => ({
	listRequests: vi.fn(async () => []),
	cancelRequest: vi.fn(),
	approveRequest: vi.fn(),
	declineRequest: vi.fn()
}));

import MediaHero from './MediaHero.svelte';
import { refreshAll } from '$app/navigation';
import { listRequests } from '#lib/api/requests.js';
import * as m from '#lib/paraglide/messages.js';

const show = {
	id: 77,
	name: 'Test Show',
	overview: '',
	first_air_date: '2020-01-01',
	genres: [],
	seasons: [],
	inLibrary: true,
	hasFile: true
};

async function renderHero(props: { readOnly: boolean; requestable: boolean }) {
	render(MediaHero, {
		props: {
			item: { ...show, requestable: props.requestable } as never,
			readOnly: props.readOnly
		}
	});
	await new Promise((resolve) => setTimeout(resolve, 0));
}

const requestMore = () => screen.queryByRole('button', { name: m.requests_requestMore() });

describe('MediaHero request action for a title in the library', () => {
	afterEach(() => {
		cleanup();
		document.body.innerHTML = '';
	});

	it('offers a viewer more seasons beside the availability', async () => {
		await renderHero({ readOnly: true, requestable: true });
		expect(screen.getByText(m.hero_available())).toBeTruthy();
		expect(requestMore()).not.toBeNull();
	});

	it('offers nothing when nothing is requestable', async () => {
		await renderHero({ readOnly: true, requestable: false });
		expect(requestMore()).toBeNull();
	});

	it('leaves the admin view without a request action', async () => {
		await renderHero({ readOnly: false, requestable: true });
		expect(screen.getByText(m.hero_available())).toBeTruthy();
		expect(requestMore()).toBeNull();
	});

	it('reloads the page once a viewer has changed a request there', async () => {
		vi.mocked(listRequests).mockResolvedValueOnce([
			{ id: 'open', mediaType: 'series', tmdbId: 77, status: 'pending' } as never
		]);
		await renderHero({ readOnly: true, requestable: true });
		await fireEvent.click(screen.getByRole('button', { name: m.requests_cancelRequest() }));
		await vi.waitFor(() => expect(refreshAll).toHaveBeenCalled());
	});
});

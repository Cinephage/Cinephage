// @vitest-environment jsdom
/**
 * Approval puts a title into the library. The person who asked still sees the
 * state of the request on the title page; nobody else gets a badge there.
 */
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { render, screen, cleanup } from '@testing-library/svelte';
import type { MediaRequest } from '#lib/api/requests.js';

const api = vi.hoisted(() => ({ listRequests: vi.fn() }));

vi.mock('$app/navigation', () => ({ refreshAll: vi.fn() }));
vi.mock('$app/state', () => ({ page: { data: {}, url: new URL('http://localhost/') } }));
vi.mock('#lib/api/requests.js', () => ({
	listRequests: api.listRequests,
	cancelRequest: vi.fn(),
	approveRequest: vi.fn(),
	declineRequest: vi.fn()
}));

import MediaHero from './MediaHero.svelte';
import * as m from '#lib/paraglide/messages.js';

const movie = {
	id: 77,
	title: 'Test Movie',
	overview: '',
	release_date: '2020-01-01',
	genres: [],
	inLibrary: true,
	hasFile: false,
	monitored: true
};
const show = {
	id: 78,
	name: 'Test Show',
	overview: '',
	first_air_date: '2020-01-01',
	genres: [],
	seasons: [],
	inLibrary: true,
	hasFile: true
};

function request(fields: Partial<MediaRequest>): MediaRequest {
	return {
		id: 'r1',
		mediaType: 'movie',
		tmdbId: 77,
		status: 'approved',
		...fields
	} as MediaRequest;
}

async function renderHero(item: object, options: { own?: boolean; readOnly?: boolean } = {}) {
	const { own = true, readOnly = true } = options;
	render(MediaHero, {
		props: {
			item: item as never,
			readOnly,
			requestState: {
				requested: 'approved',
				requestId: 'r1',
				ownRequestId: own ? 'r1' : null
			}
		}
	});
	await new Promise((resolve) => setTimeout(resolve, 0));
}

const requestButton = () =>
	screen.queryByRole('button', { name: m.requests_requestMovie() }) ??
	screen.queryByRole('button', { name: m.requests_requestSeries() });

describe('MediaHero request state for a title in the library', () => {
	beforeEach(() => api.listRequests.mockReset());
	afterEach(() => {
		cleanup();
		document.body.innerHTML = '';
	});

	it('shows the asker the download progress of a missing movie', async () => {
		api.listRequests.mockResolvedValue([
			request({ derivedStatus: 'downloading', downloadProgress: 40 })
		]);
		await renderHero(movie);
		expect(screen.getByText(m.common_missing())).toBeTruthy();
		expect(screen.getByText('Downloading 40%')).toBeTruthy();
		expect(requestButton()).toBeNull();
	});

	it('shows the asker that an approved movie is still waiting', async () => {
		api.listRequests.mockResolvedValue([request({})]);
		await renderHero(movie);
		expect(screen.getByText(m.requests_status_approved())).toBeTruthy();
	});

	it('shows the asker that a series is partially available', async () => {
		api.listRequests.mockResolvedValue([
			request({ mediaType: 'series', tmdbId: 78, derivedStatus: 'partially_available' })
		]);
		await renderHero(show);
		expect(screen.getByText(m.requests_status_partially_available())).toBeTruthy();
		expect(requestButton()).toBeNull();
	});

	it('keeps the state beside the action while more seasons can be requested', async () => {
		api.listRequests.mockResolvedValue([
			request({ mediaType: 'series', tmdbId: 78, derivedStatus: 'partially_available' })
		]);
		await renderHero({ ...show, requestable: true });
		expect(screen.getByText(m.requests_status_partially_available())).toBeTruthy();
		expect(screen.getByRole('button', { name: m.requests_requestMore() })).toBeTruthy();
	});

	it('adds nothing for a viewer who did not ask', async () => {
		api.listRequests.mockResolvedValue([request({})]);
		await renderHero(movie, { own: false });
		expect(screen.queryByText(m.requests_status_approved())).toBeNull();
		expect(requestButton()).toBeNull();
	});

	it('leaves the admin view alone', async () => {
		await renderHero(movie, { readOnly: false });
		expect(api.listRequests).not.toHaveBeenCalled();
	});

	it('offers no request action when the own request is not in the list', async () => {
		api.listRequests.mockResolvedValue([]);
		await renderHero(movie);
		expect(requestButton()).toBeNull();
	});
});

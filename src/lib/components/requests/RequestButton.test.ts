// @vitest-environment jsdom
/**
 * Outside the library an own request replaces the request action. In the
 * library the action follows what is still requestable, beside the status.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup } from '@testing-library/svelte';

const listRequests = vi.hoisted(() => vi.fn());

vi.mock('#lib/api/requests.js', () => ({ listRequests, cancelRequest: vi.fn() }));

import RequestButton from './RequestButton.svelte';
import * as m from '#lib/paraglide/messages.js';

const own = (status: string) => ({ id: status, mediaType: 'series', tmdbId: 77, status });

async function renderButton(statuses: string[], requestable?: boolean) {
	listRequests.mockResolvedValue(statuses.map(own));
	render(RequestButton, {
		props: { mediaType: 'tv', tmdbId: 77, title: 'Test Show', requestable }
	});
	await vi.waitFor(() => expect(listRequests).toHaveBeenCalled());
	await new Promise((resolve) => setTimeout(resolve, 0));
}

const button = (name: string) => screen.queryByRole('button', { name });
const fulfilled = () => screen.queryByText(m.requests_status_fulfilled());
const cancel = () => button(m.requests_cancelRequest());

describe('RequestButton', () => {
	afterEach(() => {
		cleanup();
		listRequests.mockReset();
	});

	it('shows only the status outside the library once requested', async () => {
		await renderButton(['fulfilled']);
		expect(fulfilled()).not.toBeNull();
		expect(button(m.requests_requestSeries())).toBeNull();
		expect(button(m.requests_requestMore())).toBeNull();
	});

	it('offers more seasons beside a fulfilled request', async () => {
		await renderButton(['fulfilled'], true);
		expect(fulfilled()).not.toBeNull();
		expect(button(m.requests_requestMore())).not.toBeNull();
	});

	it('shows the open request ahead of an older fulfilled one', async () => {
		await renderButton(['pending', 'fulfilled'], true);
		expect(cancel()).not.toBeNull();
		expect(fulfilled()).toBeNull();
		expect(button(m.requests_requestMore())).not.toBeNull();
	});

	it('drops an earlier fulfilled status once a later request was declined', async () => {
		// Newest first, as the list comes back.
		await renderButton(['declined', 'fulfilled'], true);
		expect(fulfilled()).toBeNull();
		expect(button(m.requests_requestMore())).not.toBeNull();
	});

	it('keeps the status without an action when nothing is left to request', async () => {
		await renderButton(['pending'], false);
		expect(cancel()).not.toBeNull();
		expect(button(m.requests_requestMore())).toBeNull();
		expect(button(m.requests_requestSeries())).toBeNull();
	});

	it('finds an album request filed under the other provider of the page', async () => {
		// Asked for from a Deezer page, then seen on the MusicBrainz one.
		listRequests.mockResolvedValue([
			{ id: 'a', mediaType: 'music', mbid: null, deezerAlbumId: '9', status: 'pending' }
		]);
		render(RequestButton, {
			props: {
				mediaType: 'music',
				mbid: 'release-group',
				deezerAlbumId: '9',
				title: 'Test Album',
				requestable: false
			}
		});
		await vi.waitFor(() => expect(cancel()).not.toBeNull());
	});
});

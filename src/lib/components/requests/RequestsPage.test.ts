// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/svelte';

const { listRequestPage, listRequesters, toastError } = vi.hoisted(() => ({
	listRequestPage: vi.fn(),
	listRequesters: vi.fn(),
	toastError: vi.fn()
}));

vi.mock('#lib/api/requests.js', () => ({
	listRequestPage,
	listRequesters,
	getRequestCounts: vi.fn(async () => ({
		counts: { pending: 0, awaiting_target: 0 },
		quota: {
			movie: { days: null, limit: null, used: 0, remaining: null, restricted: false },
			tv: { days: null, limit: null, used: 0, remaining: null, restricted: false },
			music: { days: null, limit: null, used: 0, remaining: null, restricted: false }
		}
	})),
	cancelRequest: vi.fn(),
	deleteRequest: vi.fn(),
	approveRequest: vi.fn(),
	declineRequest: vi.fn(),
	retryRequest: vi.fn(),
	fulfillRequest: vi.fn(),
	bulkRequestAction: vi.fn(),
	listNotifications: vi.fn(async () => ({ notifications: [], unreadCount: 0 })),
	markNotificationsRead: vi.fn()
}));
vi.mock('$app/env', () => ({ browser: true, dev: false }));
vi.mock('$app/navigation', () => ({
	goto: vi.fn(),
	beforeNavigate: vi.fn(),
	afterNavigate: (callback: (navigation: object) => void) =>
		queueMicrotask(() => callback({ shallow: false, type: 'enter' }))
}));
vi.mock('$app/paths', () => ({ resolve: (path: string) => path }));
vi.mock('#lib/stores/toast.svelte.js', () => ({
	toasts: { success: vi.fn(), error: toastError, warning: vi.fn(), info: vi.fn() }
}));

import RequestsPage from '../../../routes/requests/+page.svelte';

const streams: FakeEventSource[] = [];
class FakeEventSource extends EventTarget {
	static readonly OPEN = 1;
	opened = false;
	closed = false;
	constructor(readonly url: string) {
		super();
		streams.push(this);
		setTimeout(() => {
			this.opened = true;
			this.dispatchEvent(new Event('open'));
		});
	}
	/** The stream asked for through the tab's shared connection. */
	get stream() {
		return new URL(this.url, 'http://localhost').searchParams.get('stream');
	}
	close() {
		this.closed = true;
	}
	emit(requestId: string) {
		const data = JSON.stringify({ requestId });
		this.dispatchEvent(new MessageEvent('0:requests:refresh', { data }));
	}
}
const openStreams = () => streams.filter((s) => s.opened && !s.closed);
const listensTo = (stream: string) =>
	waitFor(() => expect(openStreams().map((s) => s.stream)).toEqual([stream]));

function row(id: string, own: boolean) {
	return {
		id,
		own,
		mediaType: 'movie',
		tmdbId: 1,
		title: id,
		status: 'pending',
		requestedByName: own ? 'Me' : 'Somebody',
		createdAt: '2026-01-01T00:00:00.000Z'
	};
}

function renderPage(role: 'admin' | 'user', canSeeAll = false) {
	return render(RequestsPage, { props: { data: { role, canSeeAll } as never } });
}

const lastQuery = () => listRequestPage.mock.calls.at(-1)?.[0];

beforeEach(() => {
	streams.length = 0;
	vi.stubGlobal('EventSource', FakeEventSource);
	listRequestPage.mockReset();
	listRequestPage.mockImplementation(async (options: { scope?: string }) => ({
		requests:
			options.scope === 'all'
				? [row('Own title', true), row('Other title', false)]
				: [{ ...row('Own title', true), own: undefined }],
		total: 1,
		hasMore: false
	}));
	toastError.mockReset();
	listRequesters.mockReset();
	listRequesters.mockResolvedValue([{ id: 'u1', name: 'Somebody' }]);
});

afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
});

describe('requests page - mine / all', () => {
	it('is not offered while sharing is off', async () => {
		renderPage('user');

		await screen.findByText('Own title');
		expect(screen.queryByRole('button', { name: 'Mine' })).toBeNull();
		expect(screen.queryByText('Requested by')).toBeNull();
		expect(lastQuery().scope).toBeUndefined();
		await listensTo('/api/requests/stream');
	});

	it('starts on mine, and all shows names and no actions on other rows', async () => {
		renderPage('user', true);

		await screen.findByText('Own title');
		expect(lastQuery().scope).toBeUndefined();

		await fireEvent.click(screen.getByRole('button', { name: 'All', pressed: false }));

		await screen.findByText('Other title');
		expect(lastQuery().scope).toBe('all');
		expect(screen.getByText('Requested by')).toBeTruthy();
		expect(screen.getByText('Somebody')).toBeTruthy();
		// The own pending row can be cancelled, the other one cannot.
		expect(screen.getAllByRole('button', { name: 'Cancel request' })).toHaveLength(1);
	});
});

describe('requests page - live updates', () => {
	it("asks for other people's changes only while their rows are shown", async () => {
		renderPage('user', true);
		await screen.findByText('Own title');
		await listensTo('/api/requests/stream');

		await fireEvent.click(screen.getByRole('button', { name: 'All', pressed: false }));
		await screen.findByText('Other title');
		await listensTo('/api/requests/stream?scope=all');

		await fireEvent.click(screen.getByRole('button', { name: 'Mine' }));
		await listensTo('/api/requests/stream');
	});

	it('keeps the table on screen while an event is fetched', async () => {
		renderPage('user');
		await screen.findByText('Own title');
		listRequestPage.mockReturnValue(new Promise(() => {}));

		await listensTo('/api/requests/stream');
		openStreams()[0].emit('Own title');

		await waitFor(() => expect(listRequestPage).toHaveBeenCalledTimes(2));
		expect(screen.getByText('Own title')).toBeTruthy();
	});
});

describe('requests page - requester filter', () => {
	it('is not offered to a non-admin, who never asks for the roster', async () => {
		renderPage('user', true);

		await screen.findByText('Own title');
		expect(screen.queryByRole('combobox', { name: 'Requested by' })).toBeNull();
		expect(listRequesters).not.toHaveBeenCalled();
	});

	it('narrows the list of an admin to the chosen requester', async () => {
		renderPage('admin');

		await screen.findByRole('option', { name: 'Somebody' });
		const select = screen.getByRole('combobox', { name: 'Requested by' });
		await fireEvent.change(select, { target: { value: 'u1' } });

		await waitFor(() => expect(lastQuery().requestedBy).toBe('u1'));
		expect(screen.queryByRole('button', { name: 'Mine' })).toBeNull();
	});
});

describe('requests page - requester names', () => {
	it('keeps the list when the names cannot be loaded, without offering the filter', async () => {
		listRequesters.mockRejectedValue(new Error('boom'));

		renderPage('admin');

		await screen.findByText('Own title');
		await waitFor(() => expect(listRequesters).toHaveBeenCalledTimes(1));
		expect(screen.queryByRole('combobox', { name: 'Requested by' })).toBeNull();
		expect(toastError).not.toHaveBeenCalled();
	});

	it('loads them again only for a request that is not on screen', async () => {
		renderPage('admin');
		await screen.findByRole('option', { name: 'Somebody' });

		await fireEvent.click(screen.getByRole('button', { name: 'All' }));
		await waitFor(() => expect(listRequestPage).toHaveBeenCalledTimes(2));
		await screen.findByText('Own title');
		await listensTo('/api/requests/stream');
		openStreams()[0].emit('Own title');
		await waitFor(() => expect(listRequestPage).toHaveBeenCalledTimes(3));
		expect(listRequesters).toHaveBeenCalledTimes(1);

		openStreams()[0].emit('a new one');
		await waitFor(() => expect(listRequesters).toHaveBeenCalledTimes(2));
	});
});

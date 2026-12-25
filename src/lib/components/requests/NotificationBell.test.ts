// @vitest-environment jsdom
/**
 * The notification panel closes on Escape, on a tap outside (without the tap
 * also activating what is underneath, except for marked app chrome such as the
 * side menu, which closes the panel and acts in one tap) and on navigation.
 */
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/svelte';

const navigation = vi.hoisted(() => ({
	callbacks: [] as Array<() => void>,
	goto: vi.fn()
}));
const route = vi.hoisted(() => ({ id: '/library' }));
const location = vi.hoisted(() => ({ url: new URL('http://localhost/') }));

vi.mock('$app/state', () => ({
	page: {
		route,
		get url() {
			return location.url;
		}
	}
}));

vi.mock('$app/navigation', () => ({
	goto: (url: string) => navigation.goto(url),
	afterNavigate: (callback: () => void) => {
		navigation.callbacks.push(callback);
	}
}));

const api = vi.hoisted(() => ({
	listNotifications: vi.fn(async () => ({ notifications: [] as unknown[], unreadCount: 0 })),
	markNotificationsRead: vi.fn(async () => {}),
	clearNotifications: vi.fn(async () => {})
}));

vi.mock('#lib/api/requests.js', () => api);

import NotificationBell from './NotificationBell.svelte';
import * as m from '#lib/paraglide/messages.js';

async function openPanel() {
	render(NotificationBell);
	await fireEvent.click(screen.getByRole('button', { name: m.requests_notifTitle() }));
	expect(screen.getByText(m.requests_notifEmpty())).toBeTruthy();
}

const isOpen = () => screen.queryByText(m.requests_notifEmpty()) !== null;

describe('NotificationBell panel', () => {
	beforeEach(() => {
		navigation.callbacks.length = 0;
	});

	afterEach(() => {
		cleanup();
		document.body.innerHTML = '';
	});

	it('closes on Escape', async () => {
		await openPanel();
		await fireEvent.keyDown(document.body, { key: 'Escape' });
		expect(isOpen()).toBe(false);
	});

	it('closes on a tap outside without activating what is underneath', async () => {
		await openPanel();
		const poster = document.createElement('a');
		poster.href = '#movie';
		const onPosterClick = vi.fn();
		poster.addEventListener('click', onPosterClick);
		document.body.appendChild(poster);

		await fireEvent.pointerDown(poster);
		await fireEvent.click(poster);

		expect(isOpen()).toBe(false);
		expect(onPosterClick).not.toHaveBeenCalled();
	});

	it('a tap on the side menu closes the panel and follows the link in one tap', async () => {
		await openPanel();
		const aside = document.createElement('aside');
		aside.setAttribute('data-dismiss-passthrough', '');
		const link = document.createElement('a');
		link.href = '#library';
		const onLinkClick = vi.fn();
		link.addEventListener('click', onLinkClick);
		aside.appendChild(link);
		document.body.appendChild(aside);

		await fireEvent.pointerDown(link);
		await fireEvent.click(link);

		expect(isOpen()).toBe(false);
		expect(onLinkClick).toHaveBeenCalledOnce();
	});

	it('a tap on the menu button closes the panel and opens the menu', async () => {
		await openPanel();
		const checkbox = document.createElement('input');
		checkbox.type = 'checkbox';
		checkbox.id = 'main-drawer';
		const label = document.createElement('label');
		label.htmlFor = 'main-drawer';
		label.setAttribute('data-dismiss-passthrough', '');
		label.textContent = 'menu';
		document.body.append(checkbox, label);

		await fireEvent.pointerDown(label);
		await fireEvent.click(label);

		expect(isOpen()).toBe(false);
		expect(checkbox.checked).toBe(true);
	});

	it('a tap on the bell while open closes the panel and keeps it closed', async () => {
		await openPanel();
		const bell = screen.getByRole('button', { name: m.requests_notifTitle() });
		await fireEvent.pointerDown(bell);
		await fireEvent.click(bell);
		expect(isOpen()).toBe(false);
	});

	it('stays open on a tap inside', async () => {
		await openPanel();
		await fireEvent.pointerDown(screen.getByText(m.requests_notifEmpty()));
		expect(isOpen()).toBe(true);
	});

	it('closes after navigation', async () => {
		await openPanel();
		expect(navigation.callbacks.length).toBeGreaterThan(0);
		navigation.callbacks.forEach((callback) => callback());
		await Promise.resolve();
		expect(isOpen()).toBe(false);
	});
});

describe('NotificationBell items', () => {
	const item = {
		id: 'n1',
		event: 'request_pending',
		payload: { title: 'Discovery' },
		readAt: null,
		createdAt: '2026-01-01T00:00:00.000Z'
	};

	beforeEach(() => {
		vi.clearAllMocks();
		route.id = '/library';
		location.url = new URL('http://localhost/');
		api.listNotifications.mockResolvedValue({ notifications: [item], unreadCount: 1 });
	});

	afterEach(() => {
		cleanup();
		api.listNotifications.mockResolvedValue({ notifications: [], unreadCount: 0 });
	});

	async function openWithItem() {
		render(NotificationBell);
		await fireEvent.click(screen.getByRole('button', { name: m.requests_notifTitle() }));
		return (await screen.findByText('Discovery')).closest('button')!;
	}

	it('marks the item read and opens the requests page', async () => {
		await fireEvent.click(await openWithItem());
		expect(api.markNotificationsRead).toHaveBeenCalledWith(['n1']);
		expect(navigation.goto).toHaveBeenCalledWith(expect.stringContaining('/requests'));
	});

	it('does not look or act clickable on the requests page', async () => {
		route.id = '/requests';
		const row = await openWithItem();
		expect(row.className).toContain('cursor-default');
		await fireEvent.click(row);
		expect(navigation.goto).not.toHaveBeenCalled();
	});

	it('opens a problem report on the reports tab, even from the requests tab', async () => {
		route.id = '/requests';
		api.listNotifications.mockResolvedValue({
			notifications: [{ ...item, event: 'report_opened' }],
			unreadCount: 1
		});
		await fireEvent.click(await openWithItem());
		expect(navigation.goto).toHaveBeenCalledWith(expect.stringContaining('view=reports'));
	});

	it('clears the feed', async () => {
		await openWithItem();
		await fireEvent.click(screen.getByRole('button', { name: m.requests_notifClear() }));
		expect(api.clearNotifications).toHaveBeenCalled();
	});
});

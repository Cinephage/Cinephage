// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/svelte';
import * as m from '#lib/paraglide/messages.js';
import type { ImportWait } from '#lib/server/arr-import/imported-files.js';

const { getSearchActivity } = vi.hoisted(() => ({ getSearchActivity: vi.fn() }));

vi.mock('#lib/api/activity.js', () => ({
	getSearchActivity,
	resetSearchFailures: vi.fn(),
	deleteActivity: vi.fn(),
	getSearchItemDetail: vi.fn(),
	setSearchItemPaused: vi.fn(),
	setGlobalSearchPaused: vi.fn()
}));

const { default: ActivitySearchesCard } = await import('./ActivitySearchesCard.svelte');

function show(importWait: ImportWait | null) {
	getSearchActivity.mockResolvedValue({
		success: true,
		items: [],
		total: 0,
		maxConsecutiveFailures: 5,
		globallyPaused: false,
		importWait
	});
	render(ActivitySearchesCard, { props: { filters: {}, onFiltersChange: vi.fn() } });
}

describe('import wait in the Searches tab', () => {
	afterEach(cleanup);

	it('names the folder that failed, its error and where to fix it', async () => {
		show({
			folders: [
				{ id: 'a', name: 'Films', path: '/films', failed: true, error: 'cannot be read' },
				{ id: 'b', name: 'Series', path: '/series', failed: false, error: null }
			]
		});

		const notice = await screen.findByRole('status');
		expect(notice.className).toContain('alert-warning');
		expect(notice.textContent).toContain('Films');
		expect(notice.textContent).toContain('cannot be read');
		expect(notice.textContent).toContain(m.activity_searches_importWaitPending());
		expect(screen.getByRole('link', { name: m.nav_rootFolders() }).getAttribute('href')).toContain(
			'/settings/library/libraries?tab=folders'
		);
	});

	it('only informs while the import is under way', async () => {
		show({ folders: [{ id: 'a', name: 'Films', path: '/films', failed: false, error: null }] });

		const notice = await screen.findByRole('status');
		expect(notice.className).toContain('alert-info');
		expect(screen.queryByRole('link', { name: m.nav_rootFolders() })).toBeNull();
	});

	it('shows nothing when no import is waiting', async () => {
		show(null);

		await screen.findByText(m.activity_table_noActivity());
		expect(screen.queryByText(m.activity_searches_importWaitTitle())).toBeNull();
	});
});

// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import CleanupPage from '../../../routes/settings/library/cleanup/+page.svelte';
import type { CleanupMatch, CleanupOverview, CleanupRule } from '#lib/shared/cleanup.js';

const api = vi.hoisted(() => ({
	getCleanupOverview: vi.fn(),
	previewCleanup: vi.fn(),
	createCleanupRule: vi.fn(),
	updateCleanupRule: vi.fn(),
	setCleanupRuleEnabled: vi.fn(),
	deleteCleanupRule: vi.fn(),
	setCleanupKept: vi.fn(),
	runCleanup: vi.fn()
}));
vi.mock('#lib/api/cleanup.js', () => api);
vi.mock('$app/paths', () => ({ resolve: (path: string) => path }));
vi.mock('$app/state', () => ({
	page: { data: {}, url: new URL('http://localhost/settings/library/cleanup') }
}));
vi.mock('#lib/stores/toast.svelte.js', () => ({
	toasts: { success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn() }
}));

const rule = (overrides: Partial<CleanupRule> = {}): CleanupRule => ({
	id: 'r1',
	name: 'Old movies',
	enabled: false,
	scope: 'movie',
	condition: 'watched',
	days: 30,
	action: 'files',
	libraryId: null,
	graceDays: 7,
	...overrides
});
const overview = (overrides: Partial<CleanupOverview> = {}): CleanupOverview => ({
	rules: [],
	scheduled: [],
	deleted: [],
	keeps: [],
	libraries: [],
	hasMediaServer: true,
	...overrides
});
const match = (title: string, blocker: CleanupMatch['blocker'] = null): CleanupMatch => ({
	kind: 'movie',
	targetId: title,
	mediaId: title,
	title,
	size: 1024,
	lastPlayedAt: null,
	blocker
});

describe('cleanup settings page', () => {
	beforeEach(() => {
		vi.resetAllMocks();
		api.getCleanupOverview.mockResolvedValue(overview({ rules: [rule()] }));
	});
	afterEach(() => cleanup());

	it('says that nothing is deleted while there is no rule', async () => {
		api.getCleanupOverview.mockResolvedValue(overview());
		render(CleanupPage);

		expect(await screen.findByText(/nothing is ever deleted by itself/i)).toBeTruthy();
	});

	it('only turns a rule on from the list of what it would delete', async () => {
		api.previewCleanup.mockResolvedValue([match('Alien'), match('Dune', 'seeding')]);
		render(CleanupPage);

		const toggle = (await screen.findByRole('checkbox', {
			name: 'Old movies'
		})) as HTMLInputElement;
		await fireEvent.click(toggle);

		expect(await screen.findByText('Alien')).toBeTruthy();
		expect(screen.getByText('still seeding')).toBeTruthy();
		expect(toggle.checked).toBe(false);
		expect(api.setCleanupRuleEnabled).not.toHaveBeenCalled();

		await fireEvent.click(screen.getByRole('button', { name: 'Turn on' }));

		await waitFor(() => expect(api.runCleanup).toHaveBeenCalled());
		expect(api.setCleanupRuleEnabled).toHaveBeenCalledWith('r1', true);
	});

	it('cannot turn a rule on when what it would delete is not known', async () => {
		api.previewCleanup.mockRejectedValue(new Error('Plex does not answer'));
		render(CleanupPage);

		await fireEvent.click(await screen.findByRole('checkbox', { name: 'Old movies' }));

		expect(await screen.findByText('Plex does not answer')).toBeTruthy();
		expect(screen.getByRole('button', { name: 'Turn on' }).hasAttribute('disabled')).toBe(true);
	});

	it('turns a rule off at once', async () => {
		api.getCleanupOverview.mockResolvedValue(overview({ rules: [rule({ enabled: true })] }));
		render(CleanupPage);

		await fireEvent.click(await screen.findByRole('checkbox', { name: 'Old movies' }));

		expect(api.setCleanupRuleEnabled).toHaveBeenCalledWith('r1', false);
	});

	it('adds a rule for episodes, which can only be watched ones', async () => {
		render(CleanupPage);

		await fireEvent.click(await screen.findByRole('button', { name: 'Add a rule' }));
		await fireEvent.change(screen.getByLabelText('When'), { target: { value: 'unwatched' } });
		await fireEvent.change(screen.getByLabelText('What it deletes'), {
			target: { value: 'episode' }
		});
		expect(screen.queryByLabelText('When')).toBeNull();
		await fireEvent.click(screen.getByRole('button', { name: 'Save' }));

		expect(api.createCleanupRule).toHaveBeenCalledWith({
			name: 'Episodes watched, and not played for 30 days',
			scope: 'episode',
			condition: 'watched',
			days: 30,
			action: 'files',
			libraryId: null,
			graceDays: 7
		});
	});

	it('keeps an announced title', async () => {
		api.getCleanupOverview.mockResolvedValue(
			overview({
				scheduled: [
					{
						id: 'i1',
						kind: 'movie',
						mediaId: 'm1',
						title: 'Alien',
						size: 1024,
						dueAt: '2027-01-01T00:00:00Z',
						deletedAt: null
					}
				]
			})
		);
		render(CleanupPage);

		await fireEvent.click(await screen.findByRole('button', { name: 'Keep' }));

		expect(api.setCleanupKept).toHaveBeenCalledWith('movie', 'm1', true);
	});
});

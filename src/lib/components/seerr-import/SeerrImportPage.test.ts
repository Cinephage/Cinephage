// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/svelte';
import SeerrImportPage from '../../../routes/settings/system/seerr-import/+page.svelte';
import type { SeerrImportReport } from '#lib/shared/seerr-import.js';

const api = vi.hoisted(() => ({
	previewSeerrImport: vi.fn(),
	applySeerrImport: vi.fn()
}));
vi.mock('#lib/api/seerr-import.js', () => api);
vi.mock('$app/paths', () => ({ resolve: (path: string) => path }));
vi.mock('$app/state', () => ({
	page: { data: {}, url: new URL('http://localhost/settings/system/seerr-import') }
}));

const report: SeerrImportReport = {
	applied: false,
	users: { matched: 2, unmatched: [{ seerrId: 7, name: 'Visitor', requests: 3 }] },
	requests: {
		total: 9,
		imported: 5,
		statuses: [{ from: 'completed', to: 'fulfilled', movie: 4, series: 1 }],
		skipped: { unmatched_user: 3, '4k': 1 },
		withoutTitle: 2,
		named: 0,
		unnamedBefore: 0,
		namedBefore: 0
	},
	plexTokens: {
		available: 2,
		linked: 0,
		banned: 0,
		invalid: 0,
		watchlistOn: { links: 0, movies: 0, series: 0 },
		results: { adopted: 1, kept_existing: 1 }
	}
};

const button = (name: string) => screen.getByRole('button', { name }) as HTMLButtonElement;
const type = (value: string) =>
	fireEvent.input(screen.getByLabelText(/^file name/i), { target: { value } });

async function preview() {
	render(SeerrImportPage);
	await type(' db.sqlite3 ');
	await fireEvent.click(button('Preview'));
}

describe('Seerr import page', () => {
	beforeEach(() => {
		vi.resetAllMocks();
		api.previewSeerrImport.mockResolvedValue(report);
		api.applySeerrImport.mockResolvedValue({ ...report, applied: true });
	});
	afterEach(() => cleanup());

	it('shows what an import would do, with the reasons in words', async () => {
		await preview();

		expect(await screen.findByText('Preview of db.sqlite3')).toBeTruthy();
		expect(api.previewSeerrImport).toHaveBeenCalledWith('db.sqlite3');
		expect(screen.getByText('Requests in the file: 9. To be imported: 5.')).toBeTruthy();
		expect(screen.getByRole('row', { name: /Completed Fulfilled 4 1/ })).toBeTruthy();
		expect(screen.getByText('of people who are not matched: 3')).toBeTruthy();
		expect(screen.getByText('4K: 1')).toBeTruthy();
		expect(screen.getByText('Visitor (requests: 3)')).toBeTruthy();
		expect(api.applySeerrImport).not.toHaveBeenCalled();
	});

	it('imports only the previewed file, and only after a confirmation', async () => {
		render(SeerrImportPage);
		await type('db.sqlite3');
		expect(button('Import').disabled).toBe(true);

		await fireEvent.click(button('Preview'));
		await screen.findByText('Preview of db.sqlite3');
		await type('other.db');
		expect(button('Import').disabled).toBe(true);
		await type('db.sqlite3');
		await fireEvent.click(button('Import'));
		expect(api.applySeerrImport).not.toHaveBeenCalled();

		const dialog = screen.getByRole('dialog');
		expect(dialog.textContent).toContain('Requests to add from db.sqlite3: 5.');
		await fireEvent.click(within(dialog).getByRole('button', { name: 'Import' }));

		expect(api.applySeerrImport).toHaveBeenCalledWith('db.sqlite3');
		expect(await screen.findByText('Imported from db.sqlite3')).toBeTruthy();
		expect(button('Import').disabled).toBe(true);
	});

	it('shows why a file is refused', async () => {
		api.previewSeerrImport.mockRejectedValue(
			new Error('db.sqlite3 is a link, which the import does not follow')
		);
		await preview();

		expect((await screen.findByRole('alert')).textContent).toContain('is a link');
		expect(button('Import').disabled).toBe(true);
	});

	it('offers no import when the preview finds nothing to add', async () => {
		api.previewSeerrImport.mockResolvedValue({
			...report,
			requests: { ...report.requests, imported: 0, statuses: [] }
		});
		await preview();

		await screen.findByText('Preview of db.sqlite3');
		expect(button('Import').disabled).toBe(true);
	});

	it('removes the old report when a second preview fails', async () => {
		await preview();
		await screen.findByText('Preview of db.sqlite3');
		api.previewSeerrImport.mockRejectedValue(new Error('gone'));
		await fireEvent.click(button('Preview'));

		expect((await screen.findByRole('alert')).textContent).toContain('gone');
		expect(screen.queryByText('Preview of db.sqlite3')).toBeNull();
		expect(button('Import').disabled).toBe(true);
	});

	it('keeps the preview when the import fails, so that it can be tried again', async () => {
		api.applySeerrImport.mockRejectedValueOnce(new Error('database is locked'));
		await preview();
		await screen.findByText('Preview of db.sqlite3');
		const confirm = async () => {
			await fireEvent.click(button('Import'));
			const dialog = screen.getByRole('dialog');
			await fireEvent.click(within(dialog).getByRole('button', { name: 'Import' }));
		};

		await confirm();
		expect((await screen.findByRole('alert')).textContent).toContain('database is locked');
		expect(screen.getByText('Preview of db.sqlite3')).toBeTruthy();

		await confirm();
		expect(await screen.findByText('Imported from db.sqlite3')).toBeTruthy();
		expect(screen.queryByRole('alert')).toBeNull();
	});

	it('imports nothing when the confirmation is cancelled', async () => {
		await preview();
		await screen.findByText('Preview of db.sqlite3');
		await fireEvent.click(button('Import'));
		await fireEvent.click(
			within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancel' })
		);

		expect(screen.queryByRole('dialog')).toBeNull();
		expect(api.applySeerrImport).not.toHaveBeenCalled();
	});

	it('shows a code it has no text for as it is', async () => {
		api.previewSeerrImport.mockResolvedValue({
			...report,
			requests: {
				...report.requests,
				statuses: [{ from: 'on_hold', to: 'parked', movie: 1, series: 0 }],
				skipped: { new_reason: 2 }
			}
		});
		await preview();

		expect(await screen.findByRole('row', { name: /on_hold parked 1 0/ })).toBeTruthy();
		expect(screen.getByText('new_reason: 2')).toBeTruthy();
	});

	it('says that names are read from TMDB at import', async () => {
		await preview();

		expect(
			await screen.findByText(
				'Requests whose title is not in the library: 2. Their names are read from TMDB at import, if TMDB is configured.'
			)
		).toBeTruthy();
	});

	it('says how many got a name and how many kept a number', async () => {
		api.previewSeerrImport.mockResolvedValue({
			...report,
			requests: { ...report.requests, unnamedBefore: 3 }
		});
		api.applySeerrImport.mockResolvedValue({
			...report,
			applied: true,
			requests: { ...report.requests, named: 1, unnamedBefore: 3, namedBefore: 2 }
		});
		await preview();
		await screen.findByText(/^Requests imported earlier and still shown by TMDB number: 3\./);
		await fireEvent.click(button('Import'));
		await fireEvent.click(
			within(screen.getByRole('dialog')).getByRole('button', { name: 'Import' })
		);

		expect(await screen.findByText('Requests that got a missing name: 3')).toBeTruthy();
		expect(screen.getByText('Requests still shown by TMDB number: 2')).toBeTruthy();
	});

	it('offers the import when only names are missing', async () => {
		api.previewSeerrImport.mockResolvedValue({
			...report,
			requests: {
				...report.requests,
				imported: 0,
				statuses: [],
				withoutTitle: 0,
				unnamedBefore: 2
			}
		});
		await preview();
		await screen.findByText('Preview of db.sqlite3');
		// A click opens the dialog even on a disabled button.
		expect(button('Import').disabled).toBe(false);
		await fireEvent.click(button('Import'));

		expect(screen.getByRole('dialog').textContent).toContain(
			'Requests imported earlier to look up a name for: 2.'
		);
	});
});

import { expect, test } from '@playwright/test';
import { LIBRARY_MOVIE } from './movies.js';
import { pageStarted, VIEWER, VIEWER_STATE } from './support.js';

test('an admin hides a library from a viewer and shows it again', async ({
	page: admin,
	browser
}) => {
	const viewerContext = await browser.newContext({ storageState: VIEWER_STATE });
	const viewer = await viewerContext.newPage();

	// The scan starts when the root folder is added and runs in the background.
	let movie: { id: string; libraryId: string } | undefined;
	await expect(async () => {
		const { movies } = await (await viewer.request.get('/api/library/movies')).json();
		movie = movies.find((m: { tmdbId: number }) => m.tmdbId === LIBRARY_MOVIE.id);
		expect(movie).toBeDefined();
	}).toPass({ timeout: 20_000 });
	const moviePage = `/library/movie/${movie!.id}`;
	expect((await viewer.goto(moviePage))?.status()).toBe(200);

	await admin.goto('/settings/users');
	// A click before the page's script has started does nothing: click until it does.
	await expect(async () => {
		await admin.getByRole('row').filter({ hasText: VIEWER.username }).click({ timeout: 1000 });
		await expect(admin).toHaveURL(/\/settings\/users\/.+/, { timeout: 1000 });
	}).toPass();
	await expect(admin.getByRole('heading', { name: 'Visible libraries' })).toBeVisible();
	const toggle = admin.getByRole('checkbox', { name: /^Movies/ }).first();
	await expect(toggle).toBeChecked();
	await toggle.click();
	await expect(toggle).not.toBeChecked();
	await expect(toggle).toBeEnabled();

	await viewer.goto('/library/movies');
	await expect(viewer.getByText(LIBRARY_MOVIE.title)).toHaveCount(0);
	await expect(viewer.locator('a[href="/library/movies"]')).toHaveCount(0);
	expect((await viewer.goto(moviePage))?.status()).toBe(404);
	await admin.goto(moviePage);
	await expect(admin.getByRole('heading', { name: LIBRARY_MOVIE.title }).first()).toBeVisible();

	// Before the page's script has started, a click checks the box but saves nothing.
	const started = pageStarted(admin);
	await admin.goBack();
	await started;
	await expect(toggle).not.toBeChecked();
	await toggle.click();
	await expect(toggle).toBeChecked();
	await expect(toggle).toBeEnabled();
	await viewer.goto('/library/movies');
	await expect(viewer.getByText(LIBRARY_MOVIE.title).first()).toBeVisible();
	await viewerContext.close();
});

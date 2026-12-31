import { expect, test } from '@playwright/test';
import { REQUESTED_MOVIE } from './movies.js';
import { VIEWER, VIEWER_STATE } from './support.js';

test('a viewer requests a movie and an admin approves it', async ({ page: admin, browser }) => {
	const viewerContext = await browser.newContext({ storageState: VIEWER_STATE });
	const viewer = await viewerContext.newPage();
	const moviePage = `/discover/movie/${REQUESTED_MOVIE.id}`;

	await viewer.goto(moviePage);
	await expect(viewer.getByRole('heading', { name: REQUESTED_MOVIE.title })).toBeVisible();
	await viewer.getByRole('button', { name: 'Request movie' }).click();
	await viewer.getByRole('dialog').getByRole('button', { name: 'Request movie' }).click();
	await expect(viewer.getByText('Pending', { exact: true })).toBeVisible();

	// Opens on the pending queue.
	await admin.goto('/requests');
	const row = admin.getByRole('row').filter({ hasText: REQUESTED_MOVIE.title });
	await expect(row).toContainText(VIEWER.username);
	await row.getByRole('button', { name: 'Approve' }).click();
	await expect(admin.getByText('Request approved')).toBeVisible();
	await expect(row).toHaveCount(0);

	// Approving adds the movie to the library, still without a file.
	await admin.goto('/library/movies');
	await expect(admin.getByText(REQUESTED_MOVIE.title).first()).toBeVisible();

	await viewer.goto('/requests');
	await expect(viewer.getByRole('row').filter({ hasText: REQUESTED_MOVIE.title })).toContainText(
		'Approved'
	);
	await viewerContext.close();
});

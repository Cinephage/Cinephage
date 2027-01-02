import { expect, test } from '@playwright/test';
import { CONCERT, REQUESTED_MOVIE } from './movies.js';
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
	await row.getByRole('button', { name: 'Approve', exact: true }).click();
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

test('an admin can cancel review and then approve with a chosen resolution', async ({
	page: admin,
	browser
}) => {
	const viewer = await browser.newPage({ storageState: VIEWER_STATE });
	const path = `/discover/movie/${CONCERT.id}`;
	await viewer.goto(path);
	await viewer.getByRole('button', { name: 'Request movie' }).click();
	await viewer.getByRole('dialog').getByRole('button', { name: 'Request movie' }).click();
	await expect(viewer.getByText('Pending', { exact: true })).toBeVisible();
	await admin.goto('/requests');
	const row = admin.getByRole('row').filter({ hasText: CONCERT.title });
	const edit = row.getByRole('button', { name: 'Edit and approve' });
	const preview = admin.waitForResponse(
		(r) => r.url().endsWith('/approve') && r.request().method() === 'GET'
	);
	await edit.click();
	const url = (await preview).url();
	expect((await viewer.request.get(url)).status()).toBe(403);
	expect(
		(
			await admin.request.post(url, {
				data: { settings: { rootFolderId: 'missing' } },
				headers: { origin: new URL(url).origin }
			})
		).status()
	).toBe(400);
	const dialog = admin.getByRole('dialog', { name: 'Edit and approve' });
	const resolution = dialog.getByRole('combobox', { name: 'Resolution' });
	await expect(dialog.getByRole('combobox', { name: 'Root folder' })).not.toHaveValue('');
	await resolution.selectOption('1080p');
	await dialog.getByRole('button', { name: 'Cancel' }).click();
	await expect(row).toContainText('Pending');
	await admin.goto(path);
	await admin.getByRole('button', { name: 'Edit and approve' }).click();
	await expect(resolution).toHaveValue('');
	await expect(resolution).toHaveAccessibleDescription(
		'Any follows the selected quality profile. Choose a specific resolution to download only releases in that resolution.'
	);
	await resolution.selectOption('1080p');
	const response = admin.waitForResponse(
		(r) => r.url().endsWith('/approve') && r.request().method() === 'POST'
	);
	await dialog.getByRole('button', { name: 'Approve', exact: true }).click();
	expect((await (await response).json()).request).toMatchObject({
		status: 'approved',
		desiredResolution: '1080p'
	});
	await admin.goto('/library/movies');
	await expect(admin.getByText(CONCERT.title).first()).toBeVisible();
	await viewer.close();
});

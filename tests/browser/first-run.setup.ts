import { expect, test as setup, type APIRequestContext } from '@playwright/test';
import { MOVIES_DIR } from './run-paths.js';
import { ADMIN, ADMIN_STATE, BASE_URL, VIEWER, VIEWER_STATE } from './support.js';

/** An API call from the app's own origin, as the browser would send it. */
async function send(
	request: APIRequestContext,
	method: 'POST' | 'PUT',
	path: string,
	data: unknown
) {
	const response = await request.fetch(path, { method, data, headers: { Origin: BASE_URL } });
	expect(response.ok(), `${method} ${path}: ${response.status()} ${await response.text()}`).toBe(
		true
	);
	return response.json();
}

setup('a new install is set up from the browser', async ({ page, browser }) => {
	await page.goto('/');
	await expect(page).toHaveURL(/\/setup$/);

	// A click before the page's script has started does nothing: click until it does.
	const username = page.locator('#setup-username');
	await expect(async () => {
		await page.getByRole('button', { name: 'Get Started' }).click({ timeout: 1000 });
		await expect(username).toBeVisible({ timeout: 1000 });
	}).toPass();
	await username.fill(ADMIN.username);
	await page.locator('#setup-email').fill('admin@example.com');
	await page.locator('#setup-password').fill(ADMIN.password);
	await page.locator('#setup-confirm-password').fill(ADMIN.password);
	await page.getByRole('button', { name: 'Create Account' }).click();
	await expect(page.getByRole('heading', { name: 'Setup Complete!' })).toBeVisible();

	// The account leads to the assistant, which can be left for later.
	await expect(page).toHaveURL(/\/setup\/assistant$/);
	await page.getByRole('link', { name: 'Finish later' }).click();

	// The dashboard, which only admins can open.
	await expect(page.getByRole('heading', { name: 'Dashboard' })).toBeVisible();
	await expect(page).toHaveURL(`${BASE_URL}/`);
	await page.context().storageState({ path: ADMIN_STATE });

	await send(page.request, 'PUT', '/api/settings/tmdb', { apiKey: '0'.repeat(32) });
	await send(page.request, 'POST', '/api/root-folders', {
		name: 'Movies',
		path: MOVIES_DIR,
		mediaType: 'movie',
		isDefault: true
	});
	await send(page.request, 'POST', '/api/auth/admin/create-user', {
		email: 'viewer@example.com',
		password: VIEWER.password,
		name: VIEWER.username,
		role: 'user',
		data: { username: VIEWER.username }
	});

	const viewer = await browser.newContext({ baseURL: BASE_URL, storageState: undefined });
	await send(viewer.request, 'POST', '/api/auth/sign-in/username', VIEWER);
	await viewer.storageState({ path: VIEWER_STATE });
	await viewer.close();
});

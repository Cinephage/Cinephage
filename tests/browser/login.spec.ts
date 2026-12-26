import { expect, test } from '@playwright/test';
import { ADMIN } from './support.js';

// Signed out, unlike the other tests.
test.use({ storageState: { cookies: [], origins: [] } });

// The server allows five sign-in attempts per 15 minutes, first-run.setup.ts
// uses one and this test two: keep further attempts out of this file.
test('signing in and out', async ({ page }) => {
	await page.goto('/library/movies');
	await expect(page).toHaveURL(/\/login/);

	const username = page.getByPlaceholder('Enter your username');
	const password = page.locator('input[autocomplete="current-password"]');
	const signIn = page.getByRole('button', { name: 'Sign In', exact: true });

	await username.fill(ADMIN.username);
	await password.fill('not the password');
	await signIn.click();
	await expect(page.getByText('Invalid username or password')).toBeVisible();
	await expect(page).toHaveURL(/\/login/);

	await password.fill(ADMIN.password);
	await signIn.click();
	await expect(page.getByRole('heading', { name: 'Dashboard' })).toBeVisible();

	// A second tab is signed in as well.
	const tab = await page.context().newPage();
	await tab.goto('/');
	await expect(tab.getByRole('heading', { name: 'Dashboard' })).toBeVisible();
	await tab.close();

	await page.getByRole('button', { name: 'Logout' }).click();
	await expect(page).toHaveURL(/\/login/);
	await page.goto('/library/movies');
	await expect(page).toHaveURL(/\/login/);
});

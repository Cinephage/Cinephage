import { expect, test } from '@playwright/test';
import { BASE_URL } from './support.js';

test('the setup assistant asks about telemetry until an admin says yes or no', async ({ page }) => {
	const atLastStep = await page.request.put('/api/setup', {
		data: { status: 'pending', step: 'finish' },
		headers: { Origin: BASE_URL }
	});
	expect(atLastStep.ok()).toBe(true);
	const answer = async () =>
		(await (await page.request.get('/api/system/install-count')).json()).status.enabled;

	await page.goto('/setup/assistant');
	const question = page.getByRole('heading', { name: 'Turn on telemetry?' });
	await expect(question).toBeVisible();
	expect(await answer()).toBeNull();

	// The report is only built when someone asks to see it.
	await expect(async () => {
		await page.locator('details').evaluate((details: HTMLDetailsElement) => {
			details.open = false;
			details.open = true;
		});
		await expect(page.getByText('"install_id"')).toBeVisible({ timeout: 3000 });
	}).toPass();

	await page.getByRole('button', { name: 'No, thanks' }).click();
	await expect(question).toBeHidden();
	expect(await answer()).toBe(false);

	// Neither another step nor a reload brings the question back.
	await page.getByRole('button', { name: 'Back', exact: true }).click();
	await page.goto('/setup/assistant');
	await expect(page.locator('main')).toBeVisible();
	await page.request.put('/api/setup', {
		data: { status: 'pending', step: 'finish' },
		headers: { Origin: BASE_URL }
	});
	await page.reload();
	await expect(page.getByRole('link', { name: 'Open Cinephage' })).toBeVisible();
	await expect(question).toBeHidden();
});

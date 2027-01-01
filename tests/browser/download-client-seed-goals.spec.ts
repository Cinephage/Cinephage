import { expect, test } from '@playwright/test';
import { pageStarted } from './support.js';

test('a seed time goal typed in the download client form is tested, saved and cleared', async ({
	page
}) => {
	const name = `Seed goals ${Date.now() % 1_000_000}`;
	const created = await page.request.post('/api/download-clients', {
		data: {
			name,
			implementation: 'qbittorrent',
			enabled: false,
			host: '127.0.0.1',
			// Nothing listens there: the connection test is refused at once.
			port: 1
		}
	});
	expect(created.ok()).toBe(true);

	const form = page.getByRole('dialog');
	const seedRatio = form.getByLabel('Seed ratio goal');
	const seedTime = form.getByLabel('Seed time goal');
	const openForm = async () => {
		const started = pageStarted(page);
		await page.goto('/settings/integrations/download-clients');
		await started;
		await page
			.getByRole('row')
			.filter({ hasText: name })
			.getByRole('button', { name: 'Edit' })
			.click();
	};
	const save = async () => {
		await form.getByRole('button', { name: 'Save' }).click();
		await expect(form).toHaveCount(0);
	};

	await openForm();
	await seedRatio.fill('1');
	await seedTime.fill('95');
	const tested = page.waitForResponse((response) =>
		response.url().endsWith('/api/download-clients/test')
	);
	await form.getByRole('button', { name: 'Test' }).click();
	await tested;
	await save();

	await openForm();
	await expect(seedRatio).toHaveValue('1');
	await expect(seedTime).toHaveValue('95');
	await seedTime.fill('');
	await save();

	await openForm();
	await expect(seedRatio).toHaveValue('1');
	await expect(seedTime).toHaveValue('');
});

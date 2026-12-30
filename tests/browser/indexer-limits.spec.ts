import { expect, test } from '@playwright/test';
import { pageStarted } from './support.js';

test('the limits and the release feed switch of an indexer are saved from its form', async ({
	page
}) => {
	const name = `Limits ${Date.now() % 1_000_000}`;
	// A disabled indexer is saved without a connection test.
	const created = await page.request.post('/api/indexers', {
		data: {
			name,
			definitionId: 'newznab',
			baseUrl: 'http://newznab.test',
			enabled: false,
			settings: {}
		}
	});
	expect(created.ok()).toBe(true);

	let started = pageStarted(page);
	await page.goto('/settings/integrations/indexers');
	await started;
	const editIndexer = () =>
		page.getByRole('row').filter({ hasText: name }).getByRole('button', { name: 'Edit indexer' });
	const form = page.getByRole('dialog');
	const limits = ['Rate limit', 'Daily requests', 'Daily grabs'];

	await editIndexer().click();
	for (const [index, label] of limits.entries()) {
		await form.getByLabel(label).fill(String(index + 5));
	}
	const releaseFeed = form.getByRole('checkbox', { name: /Release feed/i });
	await expect(releaseFeed).toBeChecked();
	// The feed only asks indexers with automatic search on.
	const automaticSearch = form.getByRole('checkbox', { name: /Automatic Search/i });
	await automaticSearch.uncheck();
	await expect(releaseFeed).toBeDisabled();
	await expect(releaseFeed).toBeChecked();
	await automaticSearch.check();
	await releaseFeed.uncheck();
	await form.getByRole('button', { name: 'Save' }).click();
	await expect(form).toHaveCount(0);

	started = pageStarted(page);
	await page.reload();
	await started;
	await editIndexer().click();
	for (const [index, label] of limits.entries()) {
		await expect(form.getByLabel(label)).toHaveValue(String(index + 5));
	}
	await expect(releaseFeed).not.toBeChecked();
});

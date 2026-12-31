import { expect, test } from '@playwright/test';

test('arranging the home page', async ({ page }) => {
	await page.goto('/');
	const customize = page.getByRole('button', { name: 'Customize' });
	const done = page.getByRole('button', { name: 'Done' });
	const card = (name: string) => page.getByRole('group', { name, exact: true });
	// The button is there before the page can answer a click.
	const startEditing = () =>
		expect(async () => {
			// A slow page may answer after the check below: a second click finds the button off.
			if (await done.isHidden()) await customize.click({ timeout: 1000 });
			await expect(done).toBeVisible({ timeout: 1000 });
		}).toPass();
	const top = async (name: string) => (await card(name).boundingBox())!.y;

	await startEditing();
	await card('Recently Added Music').getByRole('button', { name: 'Unpin' }).click();
	await card('Library').getByRole('button', { name: 'Move up' }).click();
	expect(await top('Library')).toBeLessThan(await top('Downloads'));

	// Dropped in the other column, a card takes the width of that column.
	await card('Recent History')
		.locator('[draggable=true]')
		.dragTo(card('Recently Added TV Shows'), { targetPosition: { x: 100, y: 10 } });
	await expect(card('Recent History').getByLabel('Width')).toHaveValue('main');

	await done.click();
	await expect(done).toBeHidden();
	await page.reload();
	await startEditing();
	await expect(card('Recently Added Music')).toBeHidden();
	await expect(card('Recent History').getByLabel('Width')).toHaveValue('main');
	expect(await top('Library')).toBeLessThan(await top('Downloads'));

	await page.getByRole('button', { name: 'Recently Added Music' }).click();
	await expect(card('Recently Added Music')).toBeVisible();

	// Cancelling keeps what was saved.
	await page.getByRole('button', { name: 'Reset', exact: true }).click();
	await page.getByRole('button', { name: 'Cancel' }).click();
	await startEditing();
	await expect(card('Recently Added Music')).toBeHidden();

	await page.getByRole('button', { name: 'Reset', exact: true }).click();
	await done.click();
	await expect(done).toBeHidden();
});

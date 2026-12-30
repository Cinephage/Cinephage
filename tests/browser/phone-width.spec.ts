import { expect, test } from '@playwright/test';
import { BASE_URL } from './support.js';

test.use({ viewport: { width: 390, height: 844 } });

// Russian has the longest button labels on this page.
test('the buttons of a settings section fit on a phone', async ({ page, context }) => {
	await context.addCookies([{ name: 'PARAGLIDE_LOCALE', value: 'ru', url: BASE_URL }]);
	await page.goto('/settings/users');
	await expect(page.locator('html')).toHaveAttribute('lang', 'ru');

	const addUser = page.locator('main .settings-section button.btn-primary').first();
	await expect(addUser).toBeVisible();
	const box = await addUser.boundingBox();
	expect(box!.x + box!.width).toBeLessThanOrEqual(390);
});

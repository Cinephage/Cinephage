import { expect, test, type Page } from '@playwright/test';

/** Whether the page still gets an answer to a small request. */
function answers(page: Page): Promise<boolean> {
	return page.evaluate(() =>
		fetch('/api/requests/count', { signal: AbortSignal.timeout(5000) }).then(
			(response) => response.ok,
			() => false
		)
	);
}

test('several open windows leave room for clicks', async ({ context }) => {
	// Over plain HTTP the browser shares six connections between all of these.
	const windows: Page[] = [];
	for (const path of ['/', '/activity', '/requests', '/settings/monitoring/tasks']) {
		const page = await context.newPage();
		const live = page.waitForRequest(
			(request) => request.headers().accept?.includes('text/event-stream') ?? false
		);
		await page.goto(path);
		await live;
		windows.push(page);
		// Time for the page to open all the live streams it wants.
		await page.waitForTimeout(500);
		expect(await answers(page), `window ${windows.length} on ${path}`).toBe(true);
	}
	for (const page of windows) expect(await answers(page)).toBe(true);

	// Live updates still arrive: a task switched off in one window follows in another.
	const [dashboard, , , tasks] = windows;
	const toggles = tasks.getByRole('checkbox', { checked: true });
	await expect(toggles.first()).toBeVisible();
	const before = await toggles.count();
	const switchTask = (enabled: boolean) =>
		dashboard.evaluate(
			(enabled) =>
				fetch('/api/tasks/missing/enabled', {
					method: 'PUT',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify({ enabled })
				}).then((response) => response.ok),
			enabled
		);
	expect(await switchTask(false)).toBe(true);
	await expect(toggles).toHaveCount(before - 1);
	expect(await switchTask(true)).toBe(true);
	await expect(toggles).toHaveCount(before);
});

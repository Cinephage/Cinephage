/** What the config and the tests share. */

import type { Page } from '@playwright/test';
import { PORT } from './run-paths.js';

export const BASE_URL = `http://localhost:${PORT}`;

export const ADMIN = { username: 'e2e_admin', password: 'Browser-tests-1!' };
export const VIEWER = { username: 'e2e_viewer', password: 'Browser-tests-2!' };

/** Signed-in browser states, written by first-run.setup.ts. */
export const ADMIN_STATE = '.playwright/admin.json';
export const VIEWER_STATE = '.playwright/viewer.json';

/**
 * Resolves once the page a navigation leads to can answer a click: it opens its
 * live updates when its script starts. Call it before the navigation.
 */
export function pageStarted(page: Page) {
	return page.waitForRequest(
		(request) => request.headers().accept?.includes('text/event-stream') ?? false
	);
}

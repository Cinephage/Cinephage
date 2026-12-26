/** What the config and the tests share. */

import { PORT } from './run-paths.js';

export const BASE_URL = `http://localhost:${PORT}`;

export const ADMIN = { username: 'e2e_admin', password: 'Browser-tests-1!' };
export const VIEWER = { username: 'e2e_viewer', password: 'Browser-tests-2!' };

/** Signed-in browser states, written by first-run.setup.ts. */
export const ADMIN_STATE = '.playwright/admin.json';
export const VIEWER_STATE = '.playwright/viewer.json';

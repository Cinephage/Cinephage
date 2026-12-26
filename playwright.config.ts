import { defineConfig, devices } from '@playwright/test';
import { ADMIN_STATE, BASE_URL } from './tests/browser/support.js';

/**
 * Browser tests: the built app, a throwaway database and no internet access
 * (see tests/browser/server.js). Run `npm run build` first.
 */
export default defineConfig({
	testDir: './tests/browser',
	outputDir: './.playwright/results',
	// One server and one database for the whole run.
	workers: 1,
	forbidOnly: !!process.env.CI,
	retries: process.env.CI ? 1 : 0,
	reporter: process.env.CI
		? [['github'], ['html', { open: 'never', outputFolder: './.playwright/report' }]]
		: 'list',
	use: {
		...devices['Desktop Chrome'],
		baseURL: BASE_URL,
		locale: 'en-US',
		trace: 'retain-on-failure',
		screenshot: 'only-on-failure'
	},
	projects: [
		{ name: 'first run', testMatch: '**/*.setup.ts' },
		{ name: 'chromium', dependencies: ['first run'], use: { storageState: ADMIN_STATE } }
	],
	webServer: {
		command: 'node tests/browser/server.js',
		url: `${BASE_URL}/health`,
		timeout: 60_000,
		// A server left from another run has a database that is already set up.
		reuseExistingServer: false
	}
});

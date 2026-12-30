import { defineConfig, devices } from '@playwright/test';
import { ADMIN_STATE, BASE_URL } from './tests/browser/support.js';

/**
 * Browser tests: the built app, a throwaway database and no internet access
 * (see tests/browser/server.js). Run `npm run build` first.
 *
 * `npm run test:browser` uses Chromium. For another browser, install it once with
 * `npx playwright install firefox webkit`, then run `npx playwright test --project=firefox`
 * (or webkit). One browser per run: the tests change the database they share.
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
		{ name: 'chromium', dependencies: ['first run'], use: { storageState: ADMIN_STATE } },
		{
			name: 'firefox',
			dependencies: ['first run'],
			use: { ...devices['Desktop Firefox'], storageState: ADMIN_STATE }
		},
		{
			name: 'webkit',
			dependencies: ['first run'],
			use: { ...devices['Desktop Safari'], storageState: ADMIN_STATE }
		}
	],
	webServer: {
		command: 'node tests/browser/server.js',
		url: `${BASE_URL}/health`,
		timeout: 60_000,
		// A server left from another run has a database that is already set up.
		reuseExistingServer: false
	}
});

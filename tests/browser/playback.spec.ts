import { expect, test, type Page } from '@playwright/test';
import { LIBRARY_MOVIE } from './movies.js';
import { BASE_URL, VIEWER_STATE } from './support.js';

test.use({ storageState: VIEWER_STATE });

/** Length of fixtures/clip.webm. */
const CLIP_SECONDS = 10;

/** The file of the movie on disk. The scan starts when the root folder is added, in the background. */
async function movieFile(page: Page): Promise<string> {
	let fileId = '';
	await expect(async () => {
		const response = await page.request.get('/api/library/movies');
		const { movies } = await response.json();
		const movie = movies.find((m: { tmdbId: number }) => m.tmdbId === LIBRARY_MOVIE.id);
		expect(movie?.files).toHaveLength(1);
		fileId = movie.files[0].id;
	}).toPass({ timeout: 20_000 });
	return `/api/streaming/library/movie/${fileId}`;
}

test('a movie found on disk plays and seeks in the browser', async ({ page, browserName }) => {
	test.skip(
		browserName === 'webkit' && process.platform === 'win32',
		'The WebKit build for Windows plays no media; the one for Linux does.'
	);
	const stream = await movieFile(page);

	await page.goto('/library/movies');
	await expect(page.getByText(LIBRARY_MOVIE.title).first()).toBeVisible();

	// The web app has no movie player of its own, so the test adds a <video> to
	// one of its pages: same cookies and same content security policy.
	await page.evaluate((src) => {
		const video = document.createElement('video');
		video.id = 'e2e-video';
		video.muted = true;
		video.src = src;
		document.body.append(video);
	}, stream);
	const video = page.locator('#e2e-video');
	const read = (name: 'currentTime' | 'duration' | 'videoWidth') =>
		video.evaluate((element, key) => (element as HTMLVideoElement)[key], name);

	await video.evaluate((element) => (element as HTMLVideoElement).play());
	await expect.poll(() => read('currentTime')).toBeGreaterThan(0.5);
	expect(await read('videoWidth')).toBeGreaterThan(0);
	expect(await read('duration')).toBeCloseTo(CLIP_SECONDS, 0);

	await video.evaluate((element) => {
		(element as HTMLVideoElement).currentTime = 7;
	});
	await expect.poll(() => read('currentTime')).toBeGreaterThan(7.2);
});

test('a movie file is served in parts, and only to signed-in people', async ({
	page,
	playwright
}) => {
	const stream = await movieFile(page);

	// Browsers seek in a large file by asking for a part of it.
	const part = await page.request.get(stream, { headers: { Range: 'bytes=100-199' } });
	expect(part.status()).toBe(206);
	expect(part.headers()['content-range']).toMatch(/^bytes 100-199\//);
	expect((await part.body()).length).toBe(100);

	// Without this empty state, the context would reuse the viewer's session.
	const signedOut = await playwright.request.newContext({
		baseURL: BASE_URL,
		storageState: { cookies: [], origins: [] }
	});
	expect((await signedOut.get(stream)).status()).toBe(401);
	await signedOut.dispose();
});

// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { OnNavigate } from '$app/navigation';
import { pictureKey, posterAtRest, posterTransition } from './poster-transition.js';

const LIST = `<a href="/library/movie/1"><div class="overflow-hidden" id="card"><img src="/api/images/tmdb/w185/matrix.jpg"></div></a>`;
const TITLE = `<div data-title-poster class="overflow-hidden" id="poster"><img src="/api/images/tmdb/w342/matrix.jpg"></div>`;

const url = (path: string) => ({ url: new URL(path, 'http://localhost') });
let named: string[];
let skipped: boolean;
let done: Promise<void>;

/** Runs a navigation whose page changes to `next` once the transition has its first picture. */
async function navigate(from: string, to: string, next: string, clicked?: string) {
	const target = clicked ? document.querySelector(clicked) : null;
	const waiting = posterTransition({
		type: target ? 'link' : 'popstate',
		event: { target },
		from: url(from),
		to: url(to),
		complete: Promise.resolve().then(() => {
			document.body.innerHTML = next;
		})
	} as unknown as OnNavigate);
	await waiting;
	await done;
}

beforeEach(() => {
	named = [];
	skipped = false;
	done = Promise.resolve();
	vi.stubGlobal('matchMedia', () => ({ matches: false }));
	vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(
		new DOMRect(10, 10, 100, 150)
	);
	HTMLImageElement.prototype.decode = () => Promise.resolve();
	const namedNow = () =>
		[...document.querySelectorAll<HTMLElement>('[style]')]
			.filter((element) => element.style.viewTransitionName === 'poster')
			.map((element) => element.id);
	document.startViewTransition = ((update: () => Promise<void>) => {
		named.push(...namedNow());
		done = Promise.resolve()
			.then(update)
			.then(() => void named.push(...namedNow()));
		return { ready: done, finished: done, skipTransition: () => (skipped = true) };
	}) as unknown as typeof document.startViewTransition;
});

afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
	document.body.innerHTML = '';
});

describe('pictureKey', () => {
	it('is the same for every size of a TMDB picture, behind a base path or not', () => {
		expect(pictureKey('http://localhost/base/api/images/tmdb/w185/a.jpg')).toBe('/a.jpg');
		expect(pictureKey('/api/images/tmdb/original/a.jpg?x=1')).toBe('/a.jpg');
	});

	it('keeps the whole path of a cover, whose file name says nothing', () => {
		expect(pictureKey('/api/music/albums/1/cover')).not.toBe(
			pictureKey('/api/music/albums/2/cover')
		);
	});
});

describe('posterTransition', () => {
	it('names the clicked poster, then the same one on the title page', async () => {
		document.body.innerHTML = LIST;
		await navigate('/', '/library/movie/1', TITLE, 'img');
		expect(named).toEqual(['card', 'poster']);
		expect(skipped).toBe(false);
	});

	it('goes back to the poster it came from, and only to that page', async () => {
		document.body.innerHTML = LIST;
		await navigate('/library/movies', '/library/movie/1', TITLE, 'img');
		named = [];
		await navigate('/library/movie/1', '/settings', LIST);
		expect(named).toEqual([]);

		document.body.innerHTML = TITLE;
		await navigate('/library/movie/1', '/library/movies', LIST);
		expect(named).toEqual(['poster', 'card']);
	});

	it('moves the row of the poster so that it lands in view', async () => {
		document.body.innerHTML = LIST;
		await navigate('/', '/library/movie/1', TITLE, 'img');
		vi.mocked(HTMLElement.prototype.getBoundingClientRect).mockImplementation(function (
			this: HTMLElement
		) {
			return this.matches('#row img')
				? new DOMRect(900, 10, 100, 150)
				: new DOMRect(0, 10, 600, 150);
		});
		await navigate('/library/movie/1', '/', `<div id="row" class="overflow-x-auto">${LIST}</div>`);
		expect(document.querySelector('#row')?.scrollLeft).toBe(400);
	});

	it('is at rest only once the poster has arrived', async () => {
		let arrive = () => {};
		const finished = new Promise<void>((resolve) => (arrive = resolve));
		document.startViewTransition = ((update: () => Promise<void>) => {
			void update();
			return { ready: Promise.resolve(), finished, skipTransition: () => {} };
		}) as unknown as typeof document.startViewTransition;
		document.body.innerHTML = LIST;
		await navigate('/', '/library/movie/1', TITLE, 'img');

		let resting = false;
		const rest = posterAtRest().then(() => (resting = true));
		await new Promise((resolve) => setTimeout(resolve));
		expect(resting).toBe(false);
		arrive();
		await rest;
		expect(resting).toBe(true);
	});

	it('gives up when the next page does not show the picture', async () => {
		document.body.innerHTML = LIST;
		await navigate('/', '/library/movie/1', '<p>Not found</p>', 'img');
		expect(skipped).toBe(true);
	});

	it('leaves other links alone, and people who asked for less motion', async () => {
		document.body.innerHTML = `<a id="text" href="/settings">Settings</a>${LIST}`;
		await navigate('/', '/settings', '', '#text');
		vi.stubGlobal('matchMedia', () => ({ matches: true }));
		document.body.innerHTML = LIST;
		await navigate('/', '/library/movie/1', TITLE, 'img');
		expect(named).toEqual([]);
	});
});

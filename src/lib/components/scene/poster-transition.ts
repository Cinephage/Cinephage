import type { OnNavigate } from '$app/navigation';

/** Marks the picture of a title page that a clicked poster grows into. */
const TITLE_POSTER = '[data-title-poster]';

/** The page a title was opened from, to shrink its poster back on the way out. */
let openedFrom: string | null = null;

let atRest: Promise<void> = Promise.resolve();

/**
 * Settles when no poster is moving. What loads later and is not needed at once can
 * wait for it: building it during the animation costs the animation its frames.
 */
export const posterAtRest = (): Promise<void> => atRest;

/** The same picture has the same key at every size TMDB serves. */
export function pictureKey(src: string): string {
	const path = src.replace(/^[a-z]+:\/\/[^/]+/i, '').replace(/[?#].*$/, '');
	return /\/api\/images\/tmdb\/[^/]+(\/[^/]+)$/.exec(path)?.[1] ?? path;
}

const pictureIn = (scope: Element | null | undefined) => scope?.querySelector('img') ?? undefined;

const keyOf = (image: HTMLImageElement) => pictureKey(image.currentSrc || image.src);

function onScreen(image: HTMLImageElement): boolean {
	const box = image.getBoundingClientRect();
	return box.width > 0 && box.bottom > 0 && box.top < innerHeight;
}

/** The rounded box around a picture, so that its corners and badges move with it. */
const frameOf = (image: HTMLImageElement) =>
	image.closest<HTMLElement>('.overflow-hidden') ?? image;

/** A row is back at its start on return: moves it to the poster, which would fly out of it otherwise. */
function showInRow(image: HTMLImageElement): void {
	const row = image.closest<HTMLElement>('.overflow-x-auto');
	if (!row) return;
	const box = image.getBoundingClientRect();
	const view = row.getBoundingClientRect();
	if (box.right > view.right) row.scrollLeft += box.right - view.right;
	else if (box.left < view.left) row.scrollLeft -= view.left - box.left;
}

/** The poster to start from, and how to find the same one on the next page. */
function origin(navigation: OnNavigate) {
	const target = navigation.to?.url.pathname;
	if (navigation.type === 'link') {
		const link = (navigation.event.target as Element | null)?.closest('a');
		const image = pictureIn(link);
		if (image && onScreen(image)) {
			return { image, candidates: () => [pictureIn(document.querySelector(TITLE_POSTER))] };
		}
	}
	const image = pictureIn(document.querySelector(TITLE_POSTER));
	if (!image || !openedFrom || target !== openedFrom || !onScreen(image)) return null;
	return { image, candidates: () => document.querySelectorAll<HTMLImageElement>('a img') };
}

/**
 * Lets a poster grow from the page it is clicked on into the title page, and
 * shrink back on return. Every other navigation is left as it is, as are browsers
 * without view transitions and people who asked for less motion.
 */
export function posterTransition(navigation: OnNavigate): Promise<void> | void {
	if (!document.startViewTransition) return;
	if (matchMedia('(prefers-reduced-motion: reduce)').matches) return;
	const from = origin(navigation);
	if (!from) return;

	const key = keyOf(from.image);
	const oldFrame = frameOf(from.image);
	const leaving = navigation.from?.url.pathname ?? null;
	let newFrame: HTMLElement | undefined;

	return new Promise((resolve) => {
		oldFrame.style.viewTransitionName = 'poster';
		const transition = document.startViewTransition(async () => {
			resolve();
			await navigation.complete.catch(() => {});
			oldFrame.style.viewTransitionName = '';
			const image = Array.from(from.candidates()).find(
				(candidate) => candidate && keyOf(candidate) === key && onScreen(candidate)
			);
			if (!image) {
				transition.skipTransition();
				return;
			}
			if (image.closest(TITLE_POSTER)) openedFrom = leaving;
			showInRow(image);
			newFrame = frameOf(image);
			newFrame.style.viewTransitionName = 'poster';
			// The larger size is a new download: a short wait beats a flash of the placeholder.
			await Promise.race([
				image.decode().catch(() => {}),
				new Promise((done) => setTimeout(done, 250))
			]);
		});
		transition.ready.catch(() => {});
		atRest = transition.finished
			.catch(() => {})
			.finally(() => {
				oldFrame.style.viewTransitionName = '';
				if (newFrame) newFrame.style.viewTransitionName = '';
			});
	});
}

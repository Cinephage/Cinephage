/**
 * Pure helpers behind the global search palette (Ctrl/Cmd+K, `/`).
 *
 * Kept free of Svelte and the DOM beyond the event shape so the shortcut
 * rules, page filtering and result ordering are unit-testable.
 */

export type GlobalSearchKind = 'page' | 'movie' | 'series' | 'tmdb-movie' | 'tmdb-tv';

export interface GlobalSearchEntry {
	/** Stable key for keyed each blocks. */
	key: string;
	kind: GlobalSearchKind;
	label: string;
	/** App path (without base); resolved at navigation time. */
	href: string;
	year?: number | null;
	posterPath?: string | null;
	hasFile?: boolean;
}

export interface GlobalSearchPage {
	href: string;
	label: string;
}

export interface LibraryHit {
	id: string;
	tmdbId: number;
	title: string;
	year: number | null;
	posterPath: string | null;
	hasFile: boolean;
}

export interface TmdbHit {
	id: number;
	media_type?: string;
	title?: string;
	name?: string;
	poster_path?: string | null;
	release_date?: string | null;
	first_air_date?: string | null;
}

/** Lowercases and strips diacritics, so "amelie" finds "Amélie". */
export function normalizeForSearch(value: string): string {
	return value
		.normalize('NFD')
		.replace(/\p{Diacritic}/gu, '')
		.toLowerCase()
		.trim();
}

/**
 * Pages whose label contains the query, prefix matches first. An empty query
 * returns the first `limit` pages so the palette is useful before typing.
 */
export function filterPages(
	pages: readonly GlobalSearchPage[],
	query: string,
	limit = 6
): GlobalSearchPage[] {
	const needle = normalizeForSearch(query);
	if (!needle) return pages.slice(0, limit);
	const scored: { page: GlobalSearchPage; score: number; index: number }[] = [];
	pages.forEach((page, index) => {
		const label = normalizeForSearch(page.label);
		const at = label.indexOf(needle);
		if (at === -1) return;
		scored.push({ page, score: at === 0 ? 0 : 1, index });
	});
	scored.sort((a, b) => a.score - b.score || a.index - b.index);
	return scored.slice(0, limit).map((entry) => entry.page);
}

function yearOf(date: string | null | undefined): number | null {
	if (!date) return null;
	const year = Number.parseInt(date.slice(0, 4), 10);
	return Number.isFinite(year) ? year : null;
}

export function libraryEntries(
	movies: readonly LibraryHit[],
	series: readonly LibraryHit[]
): GlobalSearchEntry[] {
	return [
		...movies.map<GlobalSearchEntry>((movie) => ({
			key: `movie:${movie.id}`,
			kind: 'movie',
			label: movie.title,
			href: `/library/movie/${movie.id}`,
			year: movie.year,
			posterPath: movie.posterPath,
			hasFile: movie.hasFile
		})),
		...series.map<GlobalSearchEntry>((show) => ({
			key: `series:${show.id}`,
			kind: 'series',
			label: show.title,
			href: `/library/tv/${show.id}`,
			year: show.year,
			posterPath: show.posterPath,
			hasFile: show.hasFile
		}))
	];
}

/**
 * TMDB rows that are not already listed from the library, interleaved
 * movie/TV so neither kind crowds the other out, capped at `limit`.
 */
export function tmdbEntries(
	movieHits: readonly TmdbHit[],
	tvHits: readonly TmdbHit[],
	library: { movies: readonly LibraryHit[]; series: readonly LibraryHit[] },
	limit = 6
): GlobalSearchEntry[] {
	const ownedMovies = new Set(library.movies.map((movie) => movie.tmdbId));
	const ownedSeries = new Set(library.series.map((show) => show.tmdbId));

	const movieRows = movieHits
		.filter((hit) => !ownedMovies.has(hit.id) && (hit.title ?? hit.name))
		.map<GlobalSearchEntry>((hit) => ({
			key: `tmdb-movie:${hit.id}`,
			kind: 'tmdb-movie',
			label: (hit.title ?? hit.name) as string,
			href: `/discover/movie/${hit.id}`,
			year: yearOf(hit.release_date),
			posterPath: hit.poster_path ?? null
		}));
	const tvRows = tvHits
		.filter((hit) => !ownedSeries.has(hit.id) && (hit.name ?? hit.title))
		.map<GlobalSearchEntry>((hit) => ({
			key: `tmdb-tv:${hit.id}`,
			kind: 'tmdb-tv',
			label: (hit.name ?? hit.title) as string,
			href: `/discover/tv/${hit.id}`,
			year: yearOf(hit.first_air_date),
			posterPath: hit.poster_path ?? null
		}));

	const merged: GlobalSearchEntry[] = [];
	for (let i = 0; merged.length < limit && (i < movieRows.length || i < tvRows.length); i++) {
		if (i < movieRows.length) merged.push(movieRows[i]);
		if (merged.length < limit && i < tvRows.length) merged.push(tvRows[i]);
	}
	return merged;
}

/** Index after moving by `delta` through `count` rows, wrapping at both ends. */
export function moveSelection(current: number, delta: number, count: number): number {
	if (count <= 0) return -1;
	if (current < 0) return delta > 0 ? 0 : count - 1;
	return (((current + delta) % count) + count) % count;
}

interface ShortcutEvent {
	key: string;
	ctrlKey: boolean;
	metaKey: boolean;
	altKey: boolean;
	shiftKey: boolean;
	isComposing?: boolean;
	defaultPrevented?: boolean;
	target: EventTarget | null;
}

function isEditableTarget(target: EventTarget | null): boolean {
	if (!target || typeof target !== 'object') return false;
	const element = target as { tagName?: string; isContentEditable?: boolean };
	if (element.isContentEditable) return true;
	const tag = element.tagName?.toUpperCase();
	return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
}

/**
 * True when the keystroke should open the palette: Ctrl/Cmd+K from anywhere,
 * or a bare `/` while focus is not in a text field (so typing `/` in a form
 * or path input still types it).
 */
export function isGlobalSearchShortcut(event: ShortcutEvent): boolean {
	if (event.isComposing || event.defaultPrevented) return false;
	const key = event.key.toLowerCase();
	if (key === 'k' && (event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey) {
		return true;
	}
	if (event.key === '/' && !event.ctrlKey && !event.metaKey && !event.altKey) {
		return !isEditableTarget(event.target);
	}
	return false;
}

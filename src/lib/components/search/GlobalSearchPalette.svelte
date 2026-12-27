<script lang="ts">
	/**
	 * Global search palette, opened with Ctrl/Cmd+K, `/` (outside text fields)
	 * or the search buttons in the sidebar and mobile header.
	 *
	 * Three groups, in order: pages the person can reach (the role-filtered
	 * sidebar entries), titles already in the library (local, instant) and
	 * TMDB titles not in the library (debounced, skipped when TMDB is not
	 * configured). Arrow keys move, Enter opens, Escape closes.
	 */
	import { goto } from '$app/navigation';
	import { browser } from '$app/env';
	import { tick } from 'svelte';
	import { Search, FileText, Film, Tv, Compass, Loader2, CheckCircle2 } from '@lucide/svelte';
	import ModalWrapper from '#lib/components/ui/modal/ModalWrapper.svelte';
	import * as m from '#lib/paraglide/messages.js';
	import { apiGet, ApiError } from '#lib/api/client.js';
	import { searchTmdb } from '#lib/api/discover.js';
	import { getPosterUrl } from '#lib/utils/poster-url.js';
	import { resolvePath } from '#lib/utils/routing.js';
	import {
		filterPages,
		isGlobalSearchShortcut,
		libraryEntries,
		moveSelection,
		tmdbEntries,
		type GlobalSearchEntry,
		type GlobalSearchKind,
		type GlobalSearchPage,
		type LibraryHit,
		type TmdbHit
	} from './global-search.js';

	interface Props {
		open: boolean;
		pages: GlobalSearchPage[];
	}

	let { open = $bindable(false), pages }: Props = $props();

	const LIBRARY_DEBOUNCE_MS = 120;
	const TMDB_DEBOUNCE_MS = 350;
	const TMDB_MIN_QUERY = 2;

	const inputId = 'global-search-input';
	const listboxId = 'global-search-results';

	let query = $state('');
	let selected = $state(0);
	let inputEl = $state<HTMLInputElement | null>(null);
	let listEl = $state<HTMLElement | null>(null);

	let library = $state<{ movies: LibraryHit[]; series: LibraryHit[] }>({ movies: [], series: [] });
	let tmdb = $state<{ movies: TmdbHit[]; tv: TmdbHit[] }>({ movies: [], tv: [] });
	let libraryLoading = $state(false);
	let tmdbLoading = $state(false);
	// Set once TMDB answers 503 (no API key configured), so the palette stops
	// sending two doomed requests per keystroke until the next page load.
	let tmdbUnavailable = false;

	const pageEntries = $derived<GlobalSearchEntry[]>(
		filterPages(pages, query).map((page) => ({
			key: `page:${page.href}`,
			kind: 'page',
			label: page.label,
			href: page.href
		}))
	);
	const libraryRows = $derived(libraryEntries(library.movies, library.series));
	const tmdbRows = $derived(tmdbEntries(tmdb.movies, tmdb.tv, library));

	const groups = $derived(
		[
			{ id: 'pages', label: m.search_globalPages(), entries: pageEntries },
			{ id: 'library', label: m.search_globalLibrary(), entries: libraryRows },
			{ id: 'tmdb', label: m.nav_discover(), entries: tmdbRows }
		].filter((group) => group.entries.length > 0)
	);
	const flat = $derived(groups.flatMap((group) => group.entries));
	const loading = $derived(libraryLoading || tmdbLoading);
	const shortcutLabel = $derived(
		browser && /Mac|iPhone|iPad/.test(navigator.platform) ? '⌘K' : 'Ctrl K'
	);

	function optionId(index: number): string {
		return `global-search-option-${index}`;
	}

	function kindIcon(kind: GlobalSearchKind) {
		if (kind === 'page') return FileText;
		if (kind === 'movie') return Film;
		if (kind === 'series') return Tv;
		return Compass;
	}

	function kindLabel(kind: GlobalSearchKind): string {
		if (kind === 'movie' || kind === 'tmdb-movie') return m.common_movie();
		if (kind === 'series' || kind === 'tmdb-tv') return m.common_tvShow();
		return '';
	}

	function close(): void {
		open = false;
	}

	async function choose(entry: GlobalSearchEntry | undefined): Promise<void> {
		if (!entry) return;
		open = false;
		await goto(resolvePath(entry.href));
	}

	function onInputKeydown(event: KeyboardEvent): void {
		if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
			event.preventDefault();
			selected = moveSelection(selected, event.key === 'ArrowDown' ? 1 : -1, flat.length);
		} else if (event.key === 'Enter') {
			event.preventDefault();
			void choose(flat[selected] ?? flat[0]);
		}
	}

	function onWindowKeydown(event: KeyboardEvent): void {
		if (!isGlobalSearchShortcut(event)) return;
		// `/` inside the open palette's own field is plain text; Ctrl/Cmd+K
		// toggles it shut like most command palettes.
		if (open && event.key === '/') return;
		event.preventDefault();
		open = !open || event.key === '/';
	}

	// Fresh palette on every open, focused and ready to type.
	$effect(() => {
		if (!open) return;
		query = '';
		selected = 0;
		library = { movies: [], series: [] };
		tmdb = { movies: [], tv: [] };
		void tick().then(() => inputEl?.focus());
	});

	// New results reset the highlight to the top row.
	$effect(() => {
		void flat.length;
		void query;
		selected = 0;
	});

	// Keep the highlighted row on screen while moving with the arrows.
	$effect(() => {
		if (!open || selected < 0) return;
		listEl?.querySelector(`#${optionId(selected)}`)?.scrollIntoView({ block: 'nearest' });
	});

	// Library titles: local and cheap, so a short debounce.
	$effect(() => {
		const q = query.trim();
		if (!open || !q) {
			library = { movies: [], series: [] };
			libraryLoading = false;
			return;
		}
		const controller = new AbortController();
		libraryLoading = true;
		const timer = setTimeout(async () => {
			try {
				const response = (await apiGet(
					'/api/library/search',
					{ q },
					{ signal: controller.signal }
				)) as unknown as { movies?: LibraryHit[]; series?: LibraryHit[] };
				library = { movies: response.movies ?? [], series: response.series ?? [] };
			} catch {
				if (!controller.signal.aborted) library = { movies: [], series: [] };
			} finally {
				if (!controller.signal.aborted) libraryLoading = false;
			}
		}, LIBRARY_DEBOUNCE_MS);
		return () => {
			clearTimeout(timer);
			controller.abort();
		};
	});

	// TMDB titles: remote, so wait for a pause in typing. A missing TMDB key
	// (503) or any upstream error just leaves this group empty.
	$effect(() => {
		const q = query.trim();
		if (!open || q.length < TMDB_MIN_QUERY || tmdbUnavailable) {
			tmdb = { movies: [], tv: [] };
			tmdbLoading = false;
			return;
		}
		const controller = new AbortController();
		tmdbLoading = true;
		const timer = setTimeout(async () => {
			const options = { signal: controller.signal };
			const [movies, tv] = await Promise.allSettled([
				searchTmdb({ query: q, type: 'movie' }, options),
				searchTmdb({ query: q, type: 'tv' }, options)
			]);
			if (controller.signal.aborted) return;
			tmdbUnavailable = [movies, tv].some(
				(result) =>
					result.status === 'rejected' &&
					result.reason instanceof ApiError &&
					result.reason.status === 503
			);
			tmdb = {
				movies: movies.status === 'fulfilled' ? (movies.value.results as TmdbHit[]) : [],
				tv: tv.status === 'fulfilled' ? (tv.value.results as TmdbHit[]) : []
			};
			tmdbLoading = false;
		}, TMDB_DEBOUNCE_MS);
		return () => {
			clearTimeout(timer);
			controller.abort();
		};
	});
</script>

<svelte:window onkeydown={onWindowKeydown} />

<ModalWrapper {open} onClose={close} maxWidth="2xl" labelledBy={inputId} flexContent>
	<div class="-mx-6 -mt-6 flex items-center gap-3 border-b border-base-300 px-4 py-3">
		{#if loading}
			<Loader2 class="h-5 w-5 shrink-0 animate-spin text-base-content/60" aria-hidden="true" />
		{:else}
			<Search class="h-5 w-5 shrink-0 text-base-content/60" aria-hidden="true" />
		{/if}
		<input
			bind:this={inputEl}
			bind:value={query}
			id={inputId}
			type="text"
			class="w-full bg-transparent text-base outline-none placeholder:text-base-content/50"
			placeholder={m.search_globalPlaceholder()}
			aria-label={m.search_globalPlaceholder()}
			role="combobox"
			aria-expanded={flat.length > 0}
			aria-controls={listboxId}
			aria-autocomplete="list"
			aria-activedescendant={flat.length > 0 && selected >= 0 ? optionId(selected) : undefined}
			autocomplete="off"
			spellcheck="false"
			onkeydown={onInputKeydown}
		/>
		<kbd class="kbd hidden shrink-0 kbd-sm sm:inline-flex">Esc</kbd>
	</div>

	<div bind:this={listEl} class="-mx-6 min-h-0 flex-1 overflow-y-auto px-2 py-2">
		{#if flat.length === 0}
			<p class="px-3 py-8 text-center text-sm text-base-content/60">
				{#if loading}
					{m.common_searching()}
				{:else if query.trim()}
					{m.common_noResults()}
				{:else}
					{m.search_globalEmpty()}
				{/if}
			</p>
		{:else}
			<ul id={listboxId} role="listbox" aria-label={m.action_search()}>
				{#each groups as group (group.id)}
					<li role="presentation">
						<div
							class="px-3 pt-2 pb-1 text-xs font-semibold tracking-wide text-base-content/50 uppercase"
							role="presentation"
						>
							{group.label}
						</div>
						<ul role="group" aria-label={group.label}>
							{#each group.entries as entry (entry.key)}
								{const index = $derived(flat.indexOf(entry))}
								{const Icon = $derived(kindIcon(entry.kind))}
								<!-- Keyboard selection lives on the combobox input (arrows + Enter),
								     per the ARIA combobox pattern; options are pointer targets only. -->
								<!-- svelte-ignore a11y_click_events_have_key_events -->
								<li
									id={optionId(index)}
									role="option"
									tabindex="-1"
									aria-selected={index === selected}
									class="flex cursor-pointer items-center gap-3 rounded-lg px-3 py-2 {index ===
									selected
										? 'bg-primary/15'
										: 'hover:bg-base-200'}"
									onpointermove={() => (selected = index)}
									onclick={() => choose(entry)}
								>
									{#if entry.kind !== 'page' && entry.posterPath}
										<img
											src={getPosterUrl(entry.posterPath, 'w92')}
											alt=""
											loading="lazy"
											class="h-12 w-8 shrink-0 rounded object-cover"
										/>
									{:else}
										<span
											class="grid h-8 w-8 shrink-0 place-items-center rounded bg-base-200 text-base-content/70"
										>
											<Icon class="h-4 w-4" />
										</span>
									{/if}
									<span class="min-w-0 flex-1">
										<span class="block truncate font-medium">{entry.label}</span>
										{#if entry.kind !== 'page'}
											<span class="block truncate text-xs text-base-content/60">
												{kindLabel(entry.kind)}{entry.year ? ` · ${entry.year}` : ''}
											</span>
										{/if}
									</span>
									{#if entry.hasFile}
										<CheckCircle2 class="h-4 w-4 shrink-0 text-success" aria-hidden="true" />
									{/if}
								</li>
							{/each}
						</ul>
					</li>
				{/each}
			</ul>
		{/if}
	</div>

	<div
		class="-mx-6 -mb-6 hidden items-center justify-between border-t border-base-300 px-4 py-2 text-xs text-base-content/50 sm:flex"
	>
		<span>{m.search_globalHint()}</span>
		<kbd class="kbd kbd-xs">{shortcutLabel}</kbd>
	</div>
</ModalWrapper>

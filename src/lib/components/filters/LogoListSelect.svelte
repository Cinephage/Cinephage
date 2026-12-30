<script lang="ts">
	import TmdbImage from '#lib/components/tmdb/TmdbImage.svelte';
	import { Search, X } from '@lucide/svelte';
	import * as m from '#lib/paraglide/messages.js';

	interface ListItem {
		id: number;
		name: string;
		logoPath: string | null;
	}

	let {
		items,
		selected,
		onToggle,
		searchable = false
	}: {
		items: ListItem[];
		selected: number[];
		onToggle: (id: number) => void;
		searchable?: boolean;
	} = $props();

	let query = $state('');
	const normalizedQuery = $derived(query.trim().toLowerCase());
	const visibleItems = $derived(
		normalizedQuery
			? items.filter((item) => item.name.toLowerCase().includes(normalizedQuery))
			: items
	);
</script>

<div class="space-y-2">
	{#if searchable}
		<div class="group relative">
			<Search
				class="pointer-events-none absolute top-1/2 left-3.5 z-1 h-4 w-4 -translate-y-1/2 text-base-content/60 transition-colors group-focus-within:text-primary"
			/>
			<input
				type="text"
				placeholder={m.discover_filter_searchList()}
				class="input w-full rounded-full border-base-content/20 bg-base-200/60 pr-9 pl-10 transition-all duration-200 input-sm placeholder:text-base-content/60 hover:bg-base-200 focus:border-primary/50 focus:bg-base-200 focus:ring-1 focus:ring-primary/20 focus:outline-none"
				bind:value={query}
			/>
			{#if query}
				<button
					type="button"
					class="absolute top-1/2 right-2 z-1 -translate-y-1/2 cursor-pointer rounded-full p-0.5 text-base-content/60 transition-colors hover:bg-base-300 hover:text-base-content"
					onclick={() => (query = '')}
					aria-label={m.action_clear()}
				>
					<X class="h-3.5 w-3.5" />
				</button>
			{/if}
		</div>
	{/if}

	{#if visibleItems.length === 0}
		<p class="py-4 text-center text-sm text-base-content/60">
			{items.length === 0 ? m.discover_noResultsFound() : m.discover_filter_noMatches()}
		</p>
	{:else}
		<ul class="max-h-72 space-y-1 overflow-y-auto pr-1">
			{#each visibleItems as item (item.id)}
				<li>
					<button
						type="button"
						class="flex w-full cursor-pointer items-center gap-3 rounded-lg border px-2.5 py-1.5 text-left transition-colors duration-150 {selected.includes(
							item.id
						)
							? 'border-primary bg-primary/10'
							: 'border-transparent bg-base-200/50 hover:bg-base-200'}"
						onclick={() => onToggle(item.id)}
						title={item.name}
					>
						<span class="flex h-8 w-12 shrink-0 items-center justify-center">
							{#if item.logoPath}
								<TmdbImage
									path={item.logoPath}
									size="w92"
									fit="contain"
									alt={item.name}
									class="h-8 w-12"
								/>
							{:else}
								<span class="truncate text-xs font-bold text-base-content/60">{item.name}</span>
							{/if}
						</span>
						<span class="min-w-0 flex-1 truncate text-sm font-medium">{item.name}</span>
						{#if selected.includes(item.id)}
							<svg
								xmlns="http://www.w3.org/2000/svg"
								viewBox="0 0 24 24"
								fill="none"
								stroke="currentColor"
								stroke-width="3"
								class="h-4 w-4 shrink-0 text-primary"
								aria-hidden="true"
							>
								<path stroke-linecap="round" stroke-linejoin="round" d="M5 13l4 4L19 7" />
							</svg>
						{/if}
					</button>
				</li>
			{/each}
		</ul>
	{/if}
</div>

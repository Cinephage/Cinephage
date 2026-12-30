<script lang="ts">
	import { page } from '$app/state';
	import { goto } from '$app/navigation';
	import {
		Search,
		HardDrive,
		Film,
		Tv,
		EighthNotes,
		X,
		SlidersHorizontal,
		ChevronDown
	} from '@lucide/svelte';
	import { SettingsPage } from '#lib/components/ui/settings/index.js';
	import StatusTabs from '#lib/components/settings/StatusTabs.svelte';
	import { MediaExplorerTable } from '#lib/components/status/index.js';
	import { createProgressiveRenderer } from '#lib/utils/progressive-render.svelte.ts';
	import { formatBytes } from '#lib/utils/format.js';
	import type { PageData } from './$types';
	import * as m from '#lib/paraglide/messages.js';

	let { data }: { data: PageData } = $props();

	let searchQuery = $state('');

	let qualityExpanded = $derived(
		Object.entries(data.filters).some(
			([key, value]) =>
				!['sort', 'type', 'monitored', 'hasPlays', 'library'].includes(key) && value !== 'all'
		)
	);

	const filteredItems = $derived(
		searchQuery.trim()
			? data.items.filter((item) =>
					`${item.artistName ?? ''} ${item.title}`.toLowerCase().includes(searchQuery.toLowerCase())
				)
			: data.items
	);

	const renderer = createProgressiveRenderer(() => filteredItems);

	const hasActiveFilters = $derived(
		Object.entries(data.filters).some(([key, value]) => key !== 'sort' && value !== 'all')
	);

	const qualityActiveCount = $derived(
		[
			data.filters.classification,
			data.filters.resolution,
			data.filters.videoCodec,
			data.filters.hdrFormat,
			data.filters.audioCodec,
			data.filters.container,
			data.filters.rootFolder
		].filter((v) => v !== 'all').length
	);

	function updateUrlParam(key: string, value: string) {
		const url = new URL(page.url.href);
		if (value === 'all' || (key === 'sort' && value === 'title-asc')) {
			url.searchParams.delete(key);
		} else {
			url.searchParams.set(key, value);
		}
		goto(url.pathname + url.search, { reset: false });
	}

	function handleSortChange(sort: string) {
		updateUrlParam('sort', sort);
	}

	function handleClearAll() {
		searchQuery = '';
		goto(page.url.pathname, { reset: false });
	}

	function clearInsightScope() {
		const url = new URL(page.url.href);
		url.searchParams.delete('insightId');
		goto(url.pathname + url.search, { reset: false });
	}
</script>

<svelte:head>
	<title>{m.nav_mediaExplorer()}</title>
</svelte:head>

<SettingsPage title={m.status_media_title()} subtitle={m.status_media_subtitle()}>
	<StatusTabs active="media" />
	{#snippet actions()}
		<div class="group relative w-56">
			<Search
				class="pointer-events-none absolute top-1/2 left-3.5 z-1 h-4 w-4 -translate-y-1/2 text-base-content/60 transition-colors group-focus-within:text-primary"
			/>
			<input
				type="text"
				placeholder={m.status_media_search()}
				class="input w-full rounded-full border-base-content/20 bg-base-200/60 pr-9 pl-10 transition-all duration-200 input-sm placeholder:text-base-content/60 hover:bg-base-200 focus:border-primary/50 focus:bg-base-200 focus:ring-1 focus:ring-primary/20 focus:outline-none"
				bind:value={searchQuery}
			/>
			{#if searchQuery}
				<button
					class="absolute top-1/2 right-2 z-1 -translate-y-1/2 cursor-pointer rounded-full p-0.5 text-base-content/60 transition-colors hover:bg-base-300 hover:text-base-content"
					onclick={() => (searchQuery = '')}
					aria-label={m.discover_clearSearch()}
				>
					<X class="h-3.5 w-3.5" />
				</button>
			{/if}
		</div>
	{/snippet}

	{#if data.insightContext}
		<div
			class="alert flex items-center justify-between gap-2 border border-info/20 bg-info/10 py-2 text-sm"
		>
			<span>
				{m.status_media_insightScope({
					count: data.totalCount,
					rawCount: data.insightContext.rawItemCount,
					title: data.insightContext.title
				})}
			</span>
			<button class="btn gap-1 btn-ghost btn-xs" onclick={clearInsightScope}>
				<X class="h-3 w-3" />
				{m.action_clear()}
			</button>
		</div>
	{/if}

	<!-- Stats bar -->
	<div class="flex flex-wrap items-center gap-3 text-sm text-base-content/70">
		<span class="badge badge-ghost badge-sm">
			{m.storage_itemsCount({ count: data.totalCount })}
		</span>
		{#if data.totalFileSize > 0}
			<span class="badge badge-ghost badge-sm">
				<HardDrive class="h-3 w-3" />
				{formatBytes(data.totalFileSize)}
			</span>
		{/if}
		<span class="badge badge-ghost badge-sm">
			<Film class="h-3 w-3" />
			{m.status_media_moviesCount({ count: data.movieCount })}
		</span>
		<span class="badge badge-ghost badge-sm">
			<Tv class="h-3 w-3" />
			{m.storage_seriesCount({ count: data.seriesCount })}
		</span>
		<span class="badge badge-ghost badge-sm">
			<EighthNotes class="h-3 w-3" />
			{m.storage_albumCount({ count: data.albumCount })}
		</span>
		{#if hasActiveFilters}
			<button class="btn gap-1 btn-ghost text-base-content/60 btn-xs" onclick={handleClearAll}>
				<X class="h-3 w-3" />
				{m.status_media_clearFilters()}
			</button>
		{/if}
	</div>

	<!-- Filter bar -->
	<div class="space-y-2">
		<!-- Tier 1: Primary filter chips -->
		<div class="flex flex-wrap items-center gap-2">
			<!-- Type filter -->
			<div class="join">
				<button
					class="btn join-item btn-sm {data.filters.type === 'all' ? 'btn-selected' : 'btn-ghost'}"
					onclick={() => updateUrlParam('type', 'all')}
				>
					{m.common_all()}
				</button>
				<button
					class="btn join-item btn-sm {data.filters.type === 'movie'
						? 'btn-selected'
						: 'btn-ghost'}"
					onclick={() => updateUrlParam('type', 'movie')}
				>
					<Film class="h-3.5 w-3.5" />
					{m.common_movies()}
				</button>
				<button
					class="btn join-item btn-sm {data.filters.type === 'tv' ? 'btn-selected' : 'btn-ghost'}"
					onclick={() => updateUrlParam('type', 'tv')}
				>
					<Tv class="h-3.5 w-3.5" />
					{m.blockedMedia_mediaTypeTV()}
				</button>
				<button
					class="btn join-item btn-sm {data.filters.type === 'music'
						? 'btn-selected'
						: 'btn-ghost'}"
					onclick={() => updateUrlParam('type', 'music')}
				>
					<EighthNotes class="h-3.5 w-3.5" />
					{m.nav_music()}
				</button>
			</div>

			<!-- Status filter -->
			<div class="join">
				<button
					class="btn join-item btn-sm {data.filters.monitored === 'all'
						? 'btn-selected'
						: 'btn-ghost'}"
					onclick={() => updateUrlParam('monitored', 'all')}
				>
					{m.status_media_allStatus()}
				</button>
				<button
					class="btn join-item btn-sm {data.filters.monitored === 'monitored'
						? 'btn-selected'
						: 'btn-ghost'}"
					onclick={() => updateUrlParam('monitored', 'monitored')}
				>
					{m.common_monitored()}
				</button>
				<button
					class="btn join-item btn-sm {data.filters.monitored === 'unmonitored'
						? 'btn-selected'
						: 'btn-ghost'}"
					onclick={() => updateUrlParam('monitored', 'unmonitored')}
				>
					{m.common_unmonitored()}
				</button>
			</div>

			<!-- Plays filter -->
			<div class="join">
				<button
					class="btn join-item btn-sm {data.filters.hasPlays === 'all'
						? 'btn-selected'
						: 'btn-ghost'}"
					onclick={() => updateUrlParam('hasPlays', 'all')}
				>
					{m.status_media_allPlays()}
				</button>
				<button
					class="btn join-item btn-sm {data.filters.hasPlays === 'played'
						? 'btn-selected'
						: 'btn-ghost'}"
					onclick={() => updateUrlParam('hasPlays', 'played')}
				>
					{m.status_media_played()}
				</button>
				<button
					class="btn join-item btn-sm {data.filters.hasPlays === 'neverPlayed'
						? 'btn-selected'
						: 'btn-ghost'}"
					onclick={() => updateUrlParam('hasPlays', 'neverPlayed')}
				>
					{m.status_media_neverPlayed()}
				</button>
			</div>

			{#if (data.libraries?.length ?? 0) > 1}
				<select
					class="select-bordered select w-auto select-sm"
					value={data.filters.library}
					onchange={(e) => updateUrlParam('library', (e.target as HTMLSelectElement).value)}
				>
					<option value="all">{m.library_movies_filterAllLibraries()}</option>
					{#each data.libraries ?? [] as lib (lib.id)}
						<option value={lib.id}>{lib.name}</option>
					{/each}
				</select>
			{/if}

			<!-- Quality toggle button -->
			<button
				class="btn btn-sm {qualityExpanded ? 'btn-selected' : 'btn-ghost'} gap-1"
				onclick={() => (qualityExpanded = !qualityExpanded)}
			>
				<SlidersHorizontal class="h-4 w-4" />
				{m.status_media_quality()}
				{#if qualityActiveCount > 0}
					<span class="badge badge-xs badge-primary">{qualityActiveCount}</span>
				{/if}
				<ChevronDown
					class="h-3.5 w-3.5 transition-transform {qualityExpanded ? 'rotate-180' : ''}"
				/>
			</button>
		</div>

		<!-- Tier 2: Quality & Technical filters (expandable) -->
		{#if qualityExpanded}
			<div class="flex flex-wrap items-center gap-2 rounded-lg bg-base-200/50 p-2">
				<select
					class="select-bordered select w-auto select-sm"
					value={data.filters.classification}
					onchange={(e) => updateUrlParam('classification', (e.target as HTMLSelectElement).value)}
				>
					<option value="all">{m.status_media_allClasses()}</option>
					<option value="standard">{m.library_movies_filterStandardLibrary()}</option>
					<option value="anime">{m.library_movies_filterAnimeLibrary()}</option>
				</select>

				{#if data.filterOptions.resolutions.length > 0}
					<select
						class="select-bordered select w-auto select-sm"
						value={data.filters.resolution}
						onchange={(e) => updateUrlParam('resolution', (e.target as HTMLSelectElement).value)}
					>
						<option value="all">{m.activity_filters_allResolutions()}</option>
						{#each data.filterOptions.resolutions as opt (opt)}
							<option value={opt}>{opt}</option>
						{/each}
					</select>
				{/if}

				{#if data.filterOptions.videoCodecs.length > 0}
					<select
						class="select-bordered select w-auto select-sm"
						value={data.filters.videoCodec}
						onchange={(e) => updateUrlParam('videoCodec', (e.target as HTMLSelectElement).value)}
					>
						<option value="all">{m.status_media_allCodecs()}</option>
						{#each data.filterOptions.videoCodecs as opt (opt)}
							<option value={opt}>{opt}</option>
						{/each}
					</select>
				{/if}

				{#if data.filterOptions.hdrFormats.length > 0}
					<select
						class="select-bordered select w-auto select-sm"
						value={data.filters.hdrFormat}
						onchange={(e) => updateUrlParam('hdrFormat', (e.target as HTMLSelectElement).value)}
					>
						<option value="all">{m.status_media_allHdr()}</option>
						{#each data.filterOptions.hdrFormats as opt (opt)}
							<option value={opt}>{opt}</option>
						{/each}
					</select>
				{/if}

				{#if data.filterOptions.audioCodecs.length > 0}
					<select
						class="select-bordered select w-auto select-sm"
						value={data.filters.audioCodec}
						onchange={(e) => updateUrlParam('audioCodec', (e.target as HTMLSelectElement).value)}
					>
						<option value="all">{m.status_media_allAudio()}</option>
						{#each data.filterOptions.audioCodecs as opt (opt)}
							<option value={opt}>{opt}</option>
						{/each}
					</select>
				{/if}

				{#if data.filterOptions.containers.length > 0}
					<select
						class="select-bordered select w-auto select-sm"
						value={data.filters.container}
						onchange={(e) => updateUrlParam('container', (e.target as HTMLSelectElement).value)}
					>
						<option value="all">{m.status_media_allContainers()}</option>
						{#each data.filterOptions.containers as opt (opt)}
							<option value={opt}>{opt}</option>
						{/each}
					</select>
				{/if}

				{#if (data.rootFolders?.length ?? 0) > 1}
					<select
						class="select-bordered select w-auto select-sm"
						value={data.filters.rootFolder}
						onchange={(e) => updateUrlParam('rootFolder', (e.target as HTMLSelectElement).value)}
					>
						<option value="all">{m.status_media_allFolders()}</option>
						{#each data.rootFolders ?? [] as rf (rf.id)}
							<option value={rf.id}>{rf.name || rf.path}</option>
						{/each}
					</select>
				{/if}
			</div>
		{/if}
	</div>

	<!-- Results -->
	{#if filteredItems.length === 0}
		<div class="py-16 text-center text-base-content/60">
			<HardDrive class="mx-auto mb-4 h-12 w-12 opacity-40" />
			<p class="text-lg font-medium">
				{#if searchQuery.trim()}
					{m.status_media_noMatch({ query: searchQuery })}
				{:else if hasActiveFilters}
					{m.status_media_noMatchFilters()}
				{:else}
					{m.status_media_empty()}
				{/if}
			</p>
			{#if searchQuery.trim() || hasActiveFilters}
				<button class="btn mt-4 btn-ghost btn-sm" onclick={handleClearAll}>
					{m.status_media_clearAll()}
				</button>
			{/if}
		</div>
	{:else}
		<MediaExplorerTable
			items={renderer.visible}
			currentSort={data.filters.sort}
			onSortChange={handleSortChange}
		/>

		{#if renderer.hasMore}
			<div bind:this={renderer.sentinel} class="h-1"></div>
		{/if}

		<div class="text-center text-xs text-base-content/60">
			{m.status_media_showing({ count: renderer.visible.length, total: filteredItems.length })}
		</div>
	{/if}
</SettingsPage>

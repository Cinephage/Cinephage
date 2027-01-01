<script lang="ts">
	import { fromAction } from 'svelte/attachments';
	import { resolvePath } from '#lib/utils/routing.js';
	import { imageError } from '#lib/actions/image-error.js';
	import { ChevronDown, Edit, Ellipsis, Film, Music, RefreshCw, Tv } from '@lucide/svelte';
	import { SvelteSet } from 'svelte/reactivity';
	import * as m from '#lib/paraglide/messages.js';
	import {
		formatSmartListRefresh,
		smartListDisplayName,
		smartListIntervalLabel,
		smartListKicker,
		smartListRecipe
	} from '#lib/utils/smartlist-display.js';

	interface CardList {
		id: string;
		name: string;
		description: string | null;
		mediaType: string;
		listSourceType: string;
		presetProvider?: string | null;
		sortBy?: string | null;
		filters?: unknown;
		excludeInLibrary?: boolean | null;
		autoAddBehavior?: string | null;
		autoAddLimit?: number | null;
		refreshIntervalHours: number;
		lastRefreshTime?: string | null;
		lastRefreshStatus?: string | null;
		enabled?: boolean | null;
		cachedItemCount?: number | null;
		itemsInLibrary?: number | null;
		art?: string[];
	}

	interface Props {
		list: CardList;
		/** Owner's handle when the list belongs to one account. */
		ownerName?: string | null;
		isAdmin?: boolean;
		refreshing?: boolean;
		onrefresh?: (id: string) => void;
		ontoggle?: (list: CardList) => void;
		ondelete?: (list: CardList) => void;
	}

	let {
		list,
		ownerName = null,
		isAdmin = false,
		refreshing = false,
		onrefresh,
		ontoggle,
		ondelete
	}: Props = $props();

	/** Art URLs that failed to load: the tile falls back to the kind icon. */
	let failedUrls = new SvelteSet<string>();

	const art = $derived(list.art ?? []);
	const kindDot = $derived(
		list.mediaType === 'music'
			? 'bg-accent'
			: list.mediaType === 'movie'
				? 'bg-primary'
				: 'bg-secondary'
	);
	const autoAdd = $derived(Boolean(list.autoAddBehavior && list.autoAddBehavior !== 'disabled'));
</script>

<article
	class="flex gap-4 rounded-2xl border border-base-content/10 bg-base-200/50 p-4 transition-colors hover:border-base-content/20"
>
	<a
		href={resolvePath(`/smartlists/${list.id}`)}
		class="grid h-[118px] w-[118px] shrink-0 grid-cols-2 grid-rows-2 gap-0.5 overflow-hidden rounded-xl bg-base-300"
		aria-label={m.smartlists_card_open()}
		data-sveltekit-preload-data="hover"
	>
		{#each Array(4) as _, index (index)}
			{#if art[index] && !failedUrls.has(art[index])}
				<img
					src={art[index]}
					alt=""
					class="h-full w-full object-cover"
					loading="lazy"
					{@attach fromAction(imageError, () => () => failedUrls.add(art[index]))}
				/>
			{:else}
				<div class="flex h-full w-full items-center justify-center text-base-content/25">
					{#if list.mediaType === 'movie'}
						<Film class="h-5 w-5" />
					{:else if list.mediaType === 'music'}
						<Music class="h-5 w-5" />
					{:else}
						<Tv class="h-5 w-5" />
					{/if}
				</div>
			{/if}
		{/each}
	</a>

	<div class="flex min-w-0 flex-1 flex-col">
		<div class="flex min-w-0 items-center gap-2 text-xs text-base-content/65">
			<span class="inline-block h-2 w-2 shrink-0 rounded-full {kindDot}"></span>
			<span class="truncate font-medium">{smartListKicker(list)}</span>
			{#if autoAdd}
				<span class="ml-auto badge shrink-0 badge-outline badge-sm badge-primary">
					{m.smartlists_card_autoAddTag({ count: list.autoAddLimit ?? 0 })}
				</span>
			{/if}
		</div>

		<h3 class="mt-1 truncate text-base font-bold">
			<a
				href={resolvePath(`/smartlists/${list.id}`)}
				class="hover:underline"
				data-sveltekit-preload-data="hover"
			>
				{smartListDisplayName(list, ownerName)}
			</a>
		</h3>
		<p class="mt-0.5 line-clamp-2 text-sm text-base-content/70">{smartListRecipe(list)}</p>

		<p class="mt-2 text-sm">
			{m.smartlists_itemsBadge({ count: list.cachedItemCount ?? 0 })} · {m.smartlists_inLibraryBadge(
				{
					count: list.itemsInLibrary ?? 0
				}
			)}
		</p>
		<p class="text-xs text-base-content/60">
			{m.smartlists_card_meta({
				time: formatSmartListRefresh(list.lastRefreshTime ?? null),
				interval: smartListIntervalLabel(list.refreshIntervalHours)
			})}
		</p>

		<div class="mt-auto flex flex-wrap items-center gap-1.5 pt-3">
			<a
				class="btn btn-sm"
				href={resolvePath(`/smartlists/${list.id}`)}
				data-sveltekit-preload-data="hover"
			>
				{m.smartlists_card_open()}
			</a>
			<button
				type="button"
				class="btn btn-ghost btn-sm"
				onclick={() => onrefresh?.(list.id)}
				disabled={refreshing}
			>
				<RefreshCw class="h-3.5 w-3.5 {refreshing ? 'animate-spin' : ''}" />
				{m.smartlists_detail_refreshButton()}
			</button>
			<a
				class="btn btn-ghost btn-sm"
				href={resolvePath(`/smartlists/${list.id}/edit`)}
				data-sveltekit-preload-data="hover"
			>
				<Edit class="h-3.5 w-3.5" />
				{m.smartlists_detail_editButton()}
			</a>

			{#if isAdmin && (ontoggle || ondelete)}
				<details class="dropdown dropdown-end ml-auto">
					<summary class="btn gap-1 btn-ghost btn-sm" aria-label={m.smartlists_card_more()}>
						<Ellipsis class="h-4 w-4" />
						{m.smartlists_card_more()}
						<ChevronDown class="h-3 w-3" />
					</summary>
					<ul class="dropdown-content menu z-20 w-44 rounded-box bg-base-100 p-2 shadow-xl">
						{#if ontoggle}
							<li>
								<button type="button" onclick={() => ontoggle?.(list)}>
									{list.enabled === false
										? m.smartlists_card_enable()
										: m.smartlists_card_disable()}
								</button>
							</li>
						{/if}
						{#if ondelete}
							<li>
								<button type="button" class="text-error" onclick={() => ondelete?.(list)}>
									{m.action_delete()}
								</button>
							</li>
						{/if}
					</ul>
				</details>
			{/if}
		</div>
	</div>
</article>

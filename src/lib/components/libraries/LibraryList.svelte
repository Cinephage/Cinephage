<script lang="ts">
	import * as m from '#lib/paraglide/messages.js';
	import { Film, Tv, Music, Settings, Trash2 } from '@lucide/svelte';
	import type { PageData } from '../../../routes/settings/library/libraries/$types';

	type LibraryRootFolder = {
		id: string;
		name: string;
		path?: string;
	};

	type LibraryEntity = NonNullable<PageData['libraries']>[number] & {
		rootFolders?: LibraryRootFolder[];
	};

	type StorageBreakdownItem = {
		id: string;
		usedBytes: number;
		itemCount: number;
	};

	interface Props {
		libraries: LibraryEntity[];
		storageBreakdown: StorageBreakdownItem[];
		onEdit: (library: LibraryEntity) => void;
		onDelete: (library: LibraryEntity) => void;
		formatBytes: (value: number) => string;
	}

	let { libraries, storageBreakdown, onEdit, onDelete, formatBytes }: Props = $props();

	type LibrarySection = {
		id: 'movie' | 'tv' | 'music';
		title: string;
		icon: typeof Film;
		cardClasses: string;
		libraries: LibraryEntity[];
	};

	function getStorageEntry(libraryId: string): StorageBreakdownItem | undefined {
		return storageBreakdown.find((item) => item.id === libraryId);
	}

	function formatRootFolderSummary(rootFolders: LibraryRootFolder[] | undefined) {
		if (!rootFolders || rootFolders.length === 0) return m.settings_general_noRootFoldersAssigned();
		const names = rootFolders.map((folder) => folder.name);
		if (names.length <= 2) return names.join(', ');
		return m.settings_general_rootFoldersSummaryMore({
			names: names.slice(0, 2).join(', '),
			count: names.length - 2
		});
	}

	function hasAssignedRootFolders(rootFolders: LibraryRootFolder[] | undefined): boolean {
		return (rootFolders?.length ?? 0) > 0;
	}

	const sections = $derived(
		[
			{
				id: 'movie',
				title: m.settings_general_movieLibraries(),
				icon: Film,
				cardClasses: 'bg-primary/20 text-primary',
				libraries: libraries.filter((library) => library.mediaType === 'movie')
			},
			{
				id: 'tv',
				title: m.settings_general_tvLibraries(),
				icon: Tv,
				cardClasses: 'bg-secondary/20 text-secondary',
				libraries: libraries.filter((library) => library.mediaType === 'tv')
			},
			{
				id: 'music',
				title: m.settings_general_musicLibraries(),
				icon: Music,
				cardClasses: 'bg-accent/20 text-accent',
				libraries: libraries.filter((library) => library.mediaType === 'music')
			}
		].filter((section) => section.libraries.length > 0) as LibrarySection[]
	);
</script>

{#snippet setting(label: string, enabled: boolean | null)}
	<div class="flex justify-between gap-3">
		<dt class="text-base-content/70">{label}</dt>
		<dd class="font-medium">{enabled ? m.common_enabled() : m.common_disabled()}</dd>
	</div>
{/snippet}

{#if libraries.length === 0}
	<div class="rounded-lg border border-dashed border-base-300 p-6 text-sm text-base-content/60">
		{m.settings_general_noLibrariesConfigured()}
	</div>
{:else}
	<ul class="divide-y divide-base-content/10">
		{#each sections as section (section.id)}
			{#each section.libraries as library (library.id)}
				{const usage = $derived(getStorageEntry(library.id))}
				<li
					class="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-6 gap-y-2 py-3 first:pt-0 xl:grid-cols-[minmax(0,1fr)_minmax(0,1.5fr)_11rem_14rem_5rem]"
				>
					<div class="flex min-w-0 items-center gap-3">
						<div class="rounded-lg p-2.5 {section.cardClasses}" title={section.title}>
							<section.icon class="h-5 w-5" aria-label={section.title} />
						</div>
						<h3 class="flex flex-wrap items-center gap-2">
							<span class="font-semibold">{library.name}</span>
							{#if library.isSystem}
								<span class="badge badge-ghost badge-sm">{m.settings_general_badgeSystem()}</span>
							{/if}
							{#if library.mediaSubType === 'anime'}
								<span class="badge badge-sm badge-accent">{m.settings_general_badgeAnime()}</span>
							{/if}
						</h3>
					</div>

					<p class="col-span-full text-sm text-base-content/70 xl:col-span-1">
						{m.settings_general_rootFoldersLabel()}:
						<span
							class={hasAssignedRootFolders(library.rootFolders)
								? ''
								: 'badge badge-sm badge-warning'}
						>
							{formatRootFolderSummary(library.rootFolders)}
						</span>
					</p>

					<p class="text-sm text-base-content/70 tabular-nums">
						{m.settings_general_itemsUsed({
							count: usage?.itemCount ?? 0,
							used: formatBytes(usage?.usedBytes ?? 0)
						})}
					</p>

					<dl class="col-start-1 max-w-56 space-y-1 text-sm xl:col-start-auto">
						{@render setting(m.settings_general_searchOnAddLabel(), library.defaultSearchOnAdd)}
						{#if library.mediaType !== 'music'}
							{@render setting(m.settings_general_wantSubtitles(), library.defaultWantsSubtitles)}
						{/if}
					</dl>

					<div class="col-start-2 row-start-1 flex justify-end gap-1 xl:col-start-5">
						{#if !library.isSystem}
							<button
								class="btn btn-square btn-ghost text-error btn-sm"
								onclick={() => onDelete(library)}
								title={m.action_delete()}
							>
								<Trash2 class="h-4 w-4" />
							</button>
						{/if}
						<button
							class="btn btn-square btn-ghost btn-sm"
							onclick={() => onEdit(library)}
							title={m.action_edit()}
						>
							<Settings class="h-4 w-4" />
						</button>
					</div>
				</li>
			{/each}
		{/each}
	</ul>
{/if}

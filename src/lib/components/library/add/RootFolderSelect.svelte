<script lang="ts">
	import { FolderOpen } from '@lucide/svelte';
	import { resolve } from '$app/paths';
	import * as m from '#lib/paraglide/messages.js';
	import { formatBytes } from '#lib/utils/format.js';
	import { getWritableRootFoldersForMediaType } from '#lib/utils/root-folders.js';
	import type { RootFolderWithSpaceAndDefault as RootFolder } from '#lib/types/downloadClient.js';
	import type { KindId } from '#lib/media-kinds/types.js';

	interface Props {
		mediaType: KindId;
		rootFolders: RootFolder[];
		requiredMediaSubType?: 'standard' | 'anime';
		selectedRootFolder: string;
	}

	let {
		mediaType,
		rootFolders,
		requiredMediaSubType,
		selectedRootFolder = $bindable()
	}: Props = $props();

	const filteredRootFolders = $derived(
		getWritableRootFoldersForMediaType(rootFolders, mediaType, requiredMediaSubType)
	);
	const selectedRootFolderObj = $derived(
		filteredRootFolders.find((folder) => folder.id === selectedRootFolder)
	);
</script>

<div class="form-control min-w-0">
	<label class="label" for="root-folder">
		<span class="label-text flex items-center gap-2 font-medium">
			<FolderOpen class="h-4 w-4 shrink-0" />
			{m.common_rootFolder()}
		</span>
	</label>
	{#if filteredRootFolders.length === 0}
		<div class="alert text-sm alert-warning">
			<span
				>{#if requiredMediaSubType === 'anime'}
					No Anime root folders are available for this media type.
				{:else if requiredMediaSubType === 'standard'}
					No Standard root folders are available for this media type.
				{:else}
					{m.library_add_noRootFoldersConfigured()}
				{/if}

				<a href={resolve('settings/library/libraries')} class="link"
					>{m.library_add_addOneInSettings()}</a
				>
			</span>
		</div>
	{:else}
		<select
			id="root-folder"
			class="select-bordered select w-full max-w-full"
			bind:value={selectedRootFolder}
		>
			{#each filteredRootFolders as folder (folder.id)}
				<option value={folder.id}>
					{folder.name}
					{#if folder.freeSpaceBytes}
						({m.library_add_rootFolderFree({ free: formatBytes(folder.freeSpaceBytes) })})
					{/if}
				</option>
			{/each}
		</select>
		{#if selectedRootFolderObj}
			<p class="mt-1 truncate text-xs text-base-content/60" title={selectedRootFolderObj.path}>
				{selectedRootFolderObj.path}
			</p>
		{/if}
	{/if}
</div>

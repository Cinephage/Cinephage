<script lang="ts">
	import { FolderOpen, Info } from '@lucide/svelte';
	import * as m from '#lib/paraglide/messages.js';
	import { FolderBrowser } from '#lib/components/library/index.js';
	import { sortRootFoldersForMediaType } from '#lib/utils/root-folders.js';
	import { formatBytes } from '#lib/utils/format.js';
	import { pathWithin } from '#lib/shared/path-within.js';
	import type { MusicLocation } from '#lib/types/music-location.js';
	import type { RootFolderWithSpace as RootFolder } from '#lib/types/downloadClient.js';

	interface Props {
		open: boolean;
		idPrefix: string;
		location: MusicLocation;
		rootFolders: RootFolder[];
		disabled?: boolean;
	}

	let { open, idPrefix, location, rootFolders, disabled = false }: Props = $props();

	let rootFolderId = $state('');
	let folderPath = $state('');
	let moveFiles = $state(true);
	let showFolderPicker = $state(false);

	// Re-sync whenever the modal opens, so a cancelled edit never leaks back in.
	$effect(() => {
		if (!open) return;
		rootFolderId = location.rootFolderId ?? '';
		folderPath = location.folderName ?? '';
		moveFiles = true;
		showFolderPicker = false;
	});

	const folders = $derived(sortRootFoldersForMediaType(rootFolders, 'music'));
	const selectedRoot = $derived(rootFolders.find((folder) => folder.id === rootFolderId));
	const rootChanged = $derived(Boolean(rootFolderId) && rootFolderId !== location.rootFolderId);
	const folderChanged = $derived(
		!rootChanged && folderPath.trim() !== '' && folderPath.trim() !== (location.folderName ?? '')
	);

	/** Only what differs, so an untouched dialog leaves the files alone. */
	export function getChanges() {
		if (rootChanged) {
			return { rootFolderId, moveFilesOnRootChange: location.hasFiles && moveFiles };
		}
		return folderChanged ? { folderPath: folderPath.trim() } : {};
	}
</script>

<div class="space-y-3">
	<div class="form-control w-full">
		<label class="label py-0.5" for="{idPrefix}-root-folder">
			<span class="label-text text-xs text-base-content/80">
				{m.library_seriesEdit_rootFolder()}
			</span>
		</label>
		<select
			id="{idPrefix}-root-folder"
			bind:value={rootFolderId}
			class="select-bordered select w-full select-sm"
			{disabled}
		>
			{#if !rootFolderId}
				<option value="" disabled>{m.common_notSet()}</option>
			{/if}
			{#each folders as folder (folder.id)}
				<option value={folder.id}>
					{folder.path}
					{#if folder.freeSpaceBytes}
						({formatBytes(folder.freeSpaceBytes)} {m.library_seriesEdit_free()})
					{/if}
				</option>
			{/each}
		</select>
	</div>

	{#if rootChanged && location.hasFiles}
		<label class="label cursor-pointer">
			<span class="label-text text-xs text-warning">{m.music_location_moveFiles()}</span>
			<input
				type="checkbox"
				class="toggle toggle-primary toggle-sm"
				bind:checked={moveFiles}
				{disabled}
			/>
		</label>
	{/if}

	{#if location.folderName !== null && !rootChanged}
		<div class="form-control w-full">
			<label class="label py-0.5" for="{idPrefix}-folder-path">
				<span class="label-text flex items-center gap-1 text-xs text-base-content/80">
					{m.music_location_folderName()}
					<span
						class="tooltip tooltip-right before:z-10 before:max-w-48 after:z-10 sm:before:max-w-xs"
						data-tip={m.music_location_folderHelp()}
					>
						<Info class="h-3 w-3 text-base-content/60" />
					</span>
				</span>
			</label>
			{#if showFolderPicker}
				<FolderBrowser
					value={selectedRoot?.path ?? '/'}
					onSelect={(selected) => {
						const root = selectedRoot?.path ?? '';
						folderPath = pathWithin(root, selected) ?? selected;
						showFolderPicker = false;
					}}
					onCancel={() => (showFolderPicker = false)}
				/>
			{:else}
				<div class="join w-full">
					<input
						id="{idPrefix}-folder-path"
						type="text"
						class="input-bordered input join-item flex-1 font-mono input-sm"
						bind:value={folderPath}
						{disabled}
					/>
					<button
						type="button"
						class="btn join-item border border-base-300 btn-ghost btn-sm"
						onclick={() => (showFolderPicker = true)}
						title={m.action_browse()}
						{disabled}
					>
						<FolderOpen class="h-4 w-4" />
					</button>
				</div>
			{/if}
			{#if selectedRoot && folderPath.trim()}
				<p class="mt-1 font-mono text-xs break-all text-base-content/60">
					{selectedRoot.path}/{folderPath.trim()}
				</p>
			{/if}
			{#if folderChanged}
				<p class="mt-1 text-xs text-warning">{m.music_location_folderChanged()}</p>
			{/if}
		</div>
	{/if}
</div>

<script lang="ts">
	import * as m from '#lib/paraglide/messages.js';
	import { Plus } from '@lucide/svelte';
	import { SettingsPage } from '#lib/components/ui/settings/index.js';
	import { SettingsTabs } from '#lib/components/settings/index.js';
	import RootFoldersSettings from '#lib/components/settings/RootFoldersSettings.svelte';
	import ScanningSettings from '#lib/components/settings/ScanningSettings.svelte';
	import { goto, refreshAll } from '$app/navigation';
	import { page } from '$app/state';
	import type { PageData } from './$types';
	import { LibraryList, LibraryEditModal } from '#lib/components/libraries/index.js';
	import { ModalWrapper, ModalHeader } from '#lib/components/ui/modal/index.js';
	import { toasts } from '#lib/stores/toast.svelte.js';
	import { deleteLibrary } from '#lib/api/settings.js';
	import { formatBytes } from '#lib/utils/format.js';

	type RootFolderRef = {
		id: string;
		name: string;
		path: string;
		mediaType: string;
		mediaSubType?: string;
	};
	type LibraryEntity = NonNullable<PageData['libraries']>[number] & {
		rootFolders?: RootFolderRef[];
	};
	type LibraryDeleteOption = {
		targetLibraryId: string | null;
		targetLibraryName: string;
		selectionMode: 'system' | 'choose-custom' | 'none';
		customCandidates: LibraryEntity[];
	};

	type TabId = 'libraries' | 'folders' | 'scanning';

	function initialTab(): TabId {
		const tab = page.url.searchParams.get('tab');
		return tab === 'folders' || tab === 'scanning' ? tab : 'libraries';
	}

	let { data }: { data: PageData } = $props();
	let activeTab = $state<TabId>(initialTab());
	const tabs = $derived([
		{ id: 'libraries', label: m.nav_libraries(), count: data.libraries.length },
		{ id: 'folders', label: m.nav_rootFolders(), count: data.rootFolders.length },
		{ id: 'scanning', label: m.settings_ia_tabScanning() }
	]);

	function selectTab(id: string) {
		activeTab = id === 'folders' || id === 'scanning' ? id : 'libraries';
	}

	let libraryModalOpen = $state(false);
	let editingLibraryId = $state<string | null>(null);
	let confirmLibraryDeleteOpen = $state(false);
	let deleteLibraryTarget = $state<LibraryEntity | null>(null);
	let deleteLibraryTargetOption = $state<LibraryDeleteOption | null>(null);
	let deleteLibraryDestinationId = $state<string>('');
	let deleteLibraryLoading = $state(false);

	async function clearEditQueryParam() {
		const url = new URL(page.url.href);
		if (!url.searchParams.has('edit')) return;
		url.searchParams.delete('edit');
		await goto(url.toString(), { replace: true, reset: false });
	}

	function openAddLibraryModal() {
		editingLibraryId = null;
		libraryModalOpen = true;
	}

	function openEditLibraryModal(library: LibraryEntity) {
		editingLibraryId = library.id;
		libraryModalOpen = true;
	}

	function closeLibraryModal() {
		libraryModalOpen = false;
		editingLibraryId = null;
	}

	$effect(() => {
		const editLibraryId = page.url.searchParams.get('edit');
		if (!editLibraryId || libraryModalOpen) return;
		const target = data.libraries.find((library) => library.id === editLibraryId);
		if (!target) return;
		editingLibraryId = target.id;
		libraryModalOpen = true;
		void clearEditQueryParam();
	});

	function confirmLibraryDelete(library: LibraryEntity) {
		deleteLibraryTarget = library;
		deleteLibraryDestinationId = '';
		deleteLibraryLoading = false;

		const compatibleCustomLibraries = data.libraries.filter(
			(l: LibraryEntity) =>
				l.id !== library.id &&
				l.mediaType === library.mediaType &&
				l.mediaSubType === library.mediaSubType
		);

		const systemLibrary = data.libraries.find(
			(l: LibraryEntity) => l.isSystem && l.mediaType === library.mediaType && l.id !== library.id
		);

		if (systemLibrary) {
			deleteLibraryTargetOption = {
				targetLibraryId: systemLibrary.id,
				targetLibraryName: systemLibrary.name,
				selectionMode: 'system',
				customCandidates: []
			};
		} else if (compatibleCustomLibraries.length > 0) {
			const candidate = compatibleCustomLibraries[0];
			deleteLibraryTargetOption = {
				targetLibraryId: candidate.id,
				targetLibraryName: candidate.name,
				selectionMode: 'choose-custom',
				customCandidates: compatibleCustomLibraries
			};
		} else {
			deleteLibraryTargetOption = {
				targetLibraryId: null,
				targetLibraryName: '',
				selectionMode: 'none',
				customCandidates: []
			};
		}

		confirmLibraryDeleteOpen = true;
	}

	function closeLibraryDeleteModal() {
		confirmLibraryDeleteOpen = false;
	}

	async function handleConfirmLibraryDelete() {
		if (!deleteLibraryTarget) return;
		deleteLibraryLoading = true;

		try {
			const body: Record<string, unknown> = {};
			if (deleteLibraryDestinationId) {
				body.targetLibraryId = deleteLibraryDestinationId;
			}

			await deleteLibrary(deleteLibraryTarget.id, Object.keys(body).length > 0 ? body : undefined);

			toasts.success(m.settings_general_libraryDeleted());
			confirmLibraryDeleteOpen = false;
			await refreshAll();
		} catch (error) {
			toasts.error(
				error instanceof Error ? error.message : m.settings_general_failedToDeleteLibrary()
			);
		} finally {
			deleteLibraryLoading = false;
		}
	}
</script>

<svelte:head>
	<title>{m.nav_libraries()}</title>
</svelte:head>

<SettingsPage title={m.nav_libraries()} subtitle={m.settings_general_librariesDescription()}>
	{#snippet actions()}
		{#if activeTab === 'libraries'}
			<button
				type="button"
				class="btn ml-auto w-full gap-2 btn-primary btn-sm sm:w-auto"
				onclick={openAddLibraryModal}
			>
				<Plus class="h-4 w-4" />
				{m.action_add()}
			</button>
		{/if}
	{/snippet}

	<SettingsTabs {tabs} active={activeTab} onSelect={selectTab} />

	{#if activeTab === 'libraries'}
		<LibraryList
			libraries={data.libraries}
			storageBreakdown={data.storage.libraryBreakdown}
			onEdit={openEditLibraryModal}
			onDelete={confirmLibraryDelete}
			{formatBytes}
		/>
	{:else if activeTab === 'folders'}
		<RootFoldersSettings {data} />
	{:else}
		<ScanningSettings />
	{/if}
</SettingsPage>

{#if confirmLibraryDeleteOpen}
	<ModalWrapper
		open={confirmLibraryDeleteOpen}
		onClose={closeLibraryDeleteModal}
		maxWidth="md"
		labelledBy="library-delete-modal-title"
	>
		<ModalHeader title={m.settings_general_confirmDelete()} onClose={closeLibraryDeleteModal} />
		<div class="space-y-4">
			<p>
				{m.settings_general_confirmDeleteMessagePrefix()}
				<strong>{deleteLibraryTarget?.name ?? ''}</strong>
				{m.settings_general_confirmDeleteMessageSuffix()}
			</p>

			{#if deleteLibraryTargetOption?.selectionMode === 'system'}
				<div class="rounded-lg border border-base-300 bg-base-200 p-3 text-sm text-base-content/80">
					{m.settings_general_attachedRootFoldersWillMoveTo()}
					<strong>{deleteLibraryTargetOption.targetLibraryName}</strong>.
				</div>
			{:else if deleteLibraryTargetOption?.selectionMode === 'choose-custom'}
				<div class="space-y-3">
					<div
						class="rounded-lg border border-base-300 bg-base-200 p-3 text-sm text-base-content/80"
					>
						{m.settings_general_attachedRootFoldersDefaultMoveTo()}
						<strong>{deleteLibraryTargetOption.targetLibraryName}</strong>.
					</div>
					<div class="space-y-2">
						<p class="text-sm text-base-content/80">
							{m.settings_general_optionalChooseCompatibleLibrary()}
						</p>
						<select
							class="select-bordered select w-full"
							bind:value={deleteLibraryDestinationId}
							disabled={deleteLibraryLoading}
						>
							<option value="">{deleteLibraryTargetOption.targetLibraryName}</option>
							{#each deleteLibraryTargetOption.customCandidates as candidate (candidate.id)}
								<option value={candidate.id}>{candidate.name}</option>
							{/each}
						</select>
					</div>
				</div>
			{/if}
		</div>
		<div class="modal-action mt-6 flex-wrap gap-2 border-t border-base-300 pt-4">
			<button
				type="button"
				class="btn btn-ghost"
				onclick={closeLibraryDeleteModal}
				disabled={deleteLibraryLoading}
			>
				{m.action_cancel()}
			</button>
			<button
				type="button"
				class="btn btn-error"
				onclick={handleConfirmLibraryDelete}
				disabled={deleteLibraryLoading}
			>
				{m.action_delete()}
			</button>
		</div>
	</ModalWrapper>
{/if}

{#if libraryModalOpen}
	<LibraryEditModal
		open={libraryModalOpen}
		libraryId={editingLibraryId}
		libraries={data.libraries}
		rootFolders={data.rootFolders}
		onClose={closeLibraryModal}
	/>
{/if}

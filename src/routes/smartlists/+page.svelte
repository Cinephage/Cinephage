<script lang="ts">
	import { resolvePath } from '#lib/utils/routing.js';
	import { refreshAll, goto } from '$app/navigation';
	import { SvelteSet } from 'svelte/reactivity';
	import { ConfirmationModal } from '#lib/components/ui/modal/index.js';
	import { NotificationBell } from '#lib/components/requests/index.js';
	import { Plus, List, AlertCircle } from '@lucide/svelte';
	import type { PageData } from './$types';
	import * as m from '#lib/paraglide/messages.js';
	import { refreshSmartList, deleteSmartList, updateSmartList } from '#lib/api/index.js';
	import SmartListCard from '#lib/components/smartlists/SmartListCard.svelte';
	import { formatSmartListRefresh } from '#lib/utils/smartlist-display.js';

	let { data }: { data: PageData } = $props();

	type ListRow = (typeof data.lists)[number];
	type OwnerGroup = { id: string; name: string; role: string; lists: ListRow[] };

	let refreshingIds = new SvelteSet<string>();
	let deletingIds = new SvelteSet<string>();
	let actionError = $state<string | null>(null);
	let confirmDeleteOpen = $state(false);
	let deleteLoading = $state(false);
	let deleteTarget = $state<{ id: string; name: string } | null>(null);
	/** Which lens the admin is looking through: user-owned lists, or shared ones. */
	let scope = $state<'users' | 'server'>('users');

	/** User-owned lists grouped by owner, admins first, then by name. */
	const groups = $derived.by(() => {
		const byOwner: Record<string, OwnerGroup> = {};
		for (const list of data.lists) {
			if (!list.userId) continue;
			let group = byOwner[list.userId];
			if (!group) {
				group = {
					id: list.userId,
					name: list.ownerName ?? '',
					role: list.ownerRole ?? 'user',
					lists: []
				};
				byOwner[list.userId] = group;
			}
			group.lists.push(list);
		}
		return Object.values(byOwner).sort((a, b) => {
			const rank = (group: OwnerGroup) => (group.role === 'admin' ? 0 : 1);
			return rank(a) - rank(b) || a.name.localeCompare(b.name);
		});
	});

	const serverLists = $derived(data.lists.filter((list) => !list.userId));

	function lastRefreshOf(lists: ListRow[]): string | null {
		let newest: string | null = null;
		for (const list of lists) {
			if (list.lastRefreshTime && (!newest || list.lastRefreshTime > newest)) {
				newest = list.lastRefreshTime;
			}
		}
		return newest;
	}

	function groupMeta(group: OwnerGroup): string {
		const role = group.role === 'admin' ? m.users_roleAdmin() : m.users_roleUser();
		const time = formatSmartListRefresh(lastRefreshOf(group.lists));
		const base =
			group.lists.length === 1
				? m.smartlists_ownerMetaOne({ role, time })
				: m.smartlists_ownerMetaMany({ role, count: group.lists.length, time });
		const auto = group.lists.filter((list) => list.autoAddBehavior !== 'disabled').length;
		return auto > 0 ? `${base} · ${m.smartlists_ownerAutoAdding({ count: auto })}` : base;
	}

	function navigateToCreate() {
		goto(resolvePath('/smartlists/new'));
	}

	async function refreshList(id: string) {
		actionError = null;
		refreshingIds.add(id);
		try {
			const result = (await refreshSmartList(id)) as {
				error?: string;
				errorMessage?: string;
				status?: string;
			};

			if (result?.status === 'failed') {
				throw new Error(
					result?.errorMessage ?? result?.error ?? m.smartlists_detail_refreshFailed()
				);
			}

			await refreshAll();
		} catch (error) {
			actionError = error instanceof Error ? error.message : m.smartlists_detail_refreshFailed();
		} finally {
			refreshingIds.delete(id);
		}
	}

	function openDeleteModal(list: { id: string; name: string }) {
		actionError = null;
		deleteTarget = { id: list.id, name: list.name };
		confirmDeleteOpen = true;
	}

	async function handleConfirmDelete() {
		if (!deleteTarget || deleteLoading) return;

		const { id } = deleteTarget;
		deleteLoading = true;
		deletingIds.add(id);
		try {
			await deleteSmartList(id);

			await refreshAll();
			confirmDeleteOpen = false;
			deleteTarget = null;
		} catch (error) {
			actionError = error instanceof Error ? error.message : m.smartlists_deleteFailed();
		} finally {
			deleteLoading = false;
			deletingIds.delete(id);
		}
	}

	async function toggleEnabled(list: { id: string; enabled?: boolean | null }) {
		await updateSmartList(list.id, { enabled: !list.enabled });
		await refreshAll();
	}
</script>

<svelte:head>
	<title>{m.smartlists_pageTitle()}</title>
</svelte:head>

<div class="w-full">
	{#if actionError}
		<div class="mb-4 alert py-2 alert-error">
			<AlertCircle class="h-4 w-4" />
			<span>{actionError}</span>
		</div>
	{/if}

	<div class="mb-5 flex flex-col gap-3 sm:mb-6 sm:flex-row sm:items-end sm:justify-between">
		<div class="min-w-0">
			<h1 class="text-3xl font-bold tracking-tight">{m.smartlists_heading()}</h1>
			<p class="mt-1.5 max-w-3xl text-sm text-base-content/70 sm:text-base">
				{m.smartlists_subtitle()}
			</p>
		</div>
		<div class="flex items-center gap-2">
			{#if data.isAdmin}
				<button class="btn gap-2 btn-primary btn-sm sm:w-auto" onclick={navigateToCreate}>
					<Plus class="h-4 w-4" />
					{m.smartlists_createButton()}
				</button>
			{/if}
			<!-- Desktop only: mobile already has a bell inline in its own
			     app-bar header (see root +layout.svelte). -->
			<div class="hidden items-center lg:flex">
				<div class="mx-1 h-7 w-px bg-base-content/15"></div>
				<NotificationBell />
			</div>
		</div>
	</div>

	{#if data.lists.length === 0}
		<div class="card bg-base-100 shadow-xl">
			<div class="card-body items-center text-center">
				<List class="h-16 w-16 text-base-content/30" />
				<h2 class="card-title">{m.smartlists_emptyTitle()}</h2>
				<p class="text-base-content/70">
					{m.smartlists_emptyDescription()}
				</p>
				{#if data.isAdmin}
					<button class="btn mt-4 btn-primary" onclick={navigateToCreate}>
						<Plus class="h-4 w-4" />
						{m.smartlists_createButton()}
					</button>
				{/if}
			</div>
		</div>
	{:else}
		{#if data.isAdmin}
			<div
				class="mb-5 inline-flex gap-1 rounded-xl border border-base-content/10 bg-base-200/40 p-1"
			>
				<button
					class="btn gap-2 btn-sm {scope === 'users' ? 'btn-selected' : 'btn-ghost'}"
					onclick={() => (scope = 'users')}
				>
					{m.smartlists_scopeUsers()}
					<span class="badge badge-ghost badge-sm">{groups.length}</span>
				</button>
				<button
					class="btn gap-2 btn-sm {scope === 'server' ? 'btn-selected' : 'btn-ghost'}"
					onclick={() => (scope = 'server')}
				>
					{m.smartlists_scopeServer()}
					<span class="badge badge-ghost badge-sm">{serverLists.length}</span>
				</button>
			</div>
		{/if}

		{#if data.isAdmin && scope === 'server'}
			{#if serverLists.length === 0}
				<div class="rounded-2xl border border-dashed border-base-content/20 bg-base-200/30 p-8">
					<h2 class="text-lg font-semibold">{m.smartlists_serverEmptyTitle()}</h2>
					<p class="mt-1.5 max-w-2xl text-sm text-base-content/70">
						{m.smartlists_serverEmptyBody()}
					</p>
					<button class="btn mt-4 btn-primary btn-sm" onclick={navigateToCreate}>
						<Plus class="h-4 w-4" />
						{m.smartlists_serverEmptyCta()}
					</button>
				</div>
			{:else}
				<div class="grid gap-4 lg:grid-cols-2">
					{#each serverLists as list (list.id)}
						<SmartListCard
							{list}
							ownerName={list.ownerName}
							isAdmin
							refreshing={refreshingIds.has(list.id)}
							onrefresh={refreshList}
							ontoggle={(target) => toggleEnabled(target)}
							ondelete={(target) => openDeleteModal(target)}
						/>
					{/each}
				</div>
			{/if}
		{:else if data.isAdmin}
			{#if groups.length === 0}
				<p class="text-sm text-base-content/60">{m.smartlists_usersEmpty()}</p>
			{:else}
				<div class="space-y-7">
					{#each groups as group (group.id)}
						<section>
							<div class="mb-3 flex flex-wrap items-center gap-3">
								<div
									class="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-accent text-sm font-bold text-accent-content"
								>
									{group.name.slice(0, 1).toUpperCase()}
								</div>
								<div class="min-w-0">
									<h2 class="truncate text-base font-bold">{group.name}</h2>
									<p class="text-xs text-base-content/60">{groupMeta(group)}</p>
								</div>
								<a
									class="btn ml-auto btn-ghost btn-sm"
									href={resolvePath(`/smartlists/user/${group.id}`)}
									data-sveltekit-preload-data="hover"
								>
									{m.smartlists_userListsLink({ name: group.name })} →
								</a>
							</div>
							<div class="grid gap-4 lg:grid-cols-2">
								{#each group.lists as list (list.id)}
									<SmartListCard
										{list}
										ownerName={list.ownerName}
										isAdmin
										refreshing={refreshingIds.has(list.id)}
										onrefresh={refreshList}
										ontoggle={(target) => toggleEnabled(target)}
										ondelete={(target) => openDeleteModal(target)}
									/>
								{/each}
							</div>
						</section>
					{/each}
				</div>
			{/if}
		{:else}
			<div class="grid gap-4 lg:grid-cols-2">
				{#each data.lists as list (list.id)}
					<SmartListCard
						{list}
						ownerName={list.ownerName}
						refreshing={refreshingIds.has(list.id)}
						onrefresh={refreshList}
					/>
				{/each}
			</div>
		{/if}
	{/if}
</div>

<ConfirmationModal
	open={confirmDeleteOpen}
	title={m.smartlists_deleteTitle()}
	messagePrefix={m.smartlists_deleteMessagePrefix()}
	messageEmphasis={deleteTarget?.name ?? m.smartlists_deleteMessageFallback()}
	messageSuffix={m.smartlists_deleteMessageSuffix()}
	confirmLabel={m.action_delete()}
	confirmVariant="error"
	loading={deleteLoading}
	onConfirm={handleConfirmDelete}
	onCancel={() => {
		confirmDeleteOpen = false;
		deleteTarget = null;
	}}
/>

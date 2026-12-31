<script lang="ts">
	import { resolvePath } from '#lib/utils/routing.js';
	import { refreshAll, goto } from '$app/navigation';
	import { SvelteSet } from 'svelte/reactivity';
	import { ChevronLeft, Plus, AlertCircle, List } from '@lucide/svelte';
	import type { PageData } from './$types';
	import * as m from '#lib/paraglide/messages.js';
	import { refreshSmartList } from '#lib/api/index.js';
	import SmartListCard from '#lib/components/smartlists/SmartListCard.svelte';

	let { data }: { data: PageData } = $props();

	let refreshingIds = new SvelteSet<string>();
	let actionError = $state<string | null>(null);

	const roleLabel = $derived(
		data.owner.role === 'admin' ? m.users_roleAdmin() : m.users_roleUser()
	);
	const autoAdding = $derived(
		data.lists.filter((list) => list.autoAddBehavior !== 'disabled').length
	);

	function goBack() {
		goto(resolvePath('/smartlists'));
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
</script>

<svelte:head>
	<title>{data.owner.name} · {m.smartlists_pageTitle()}</title>
</svelte:head>

<div class="w-full">
	{#if actionError}
		<div class="mb-4 alert py-2 alert-error">
			<AlertCircle class="h-4 w-4" />
			<span>{actionError}</span>
		</div>
	{/if}

	<button class="btn -ml-2 gap-1 btn-ghost btn-sm" onclick={goBack}>
		<ChevronLeft class="h-4 w-4" />
		{m.smartlists_heading()}
	</button>

	<div class="mt-3 mb-5 flex flex-wrap items-center gap-3 sm:mb-6">
		<div
			class="flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-accent text-base font-bold text-accent-content"
		>
			{data.owner.name.slice(0, 1).toUpperCase()}
		</div>
		<div class="min-w-0">
			<h1 class="truncate text-3xl font-bold tracking-tight">{data.owner.name}</h1>
			<p class="mt-0.5 text-sm text-base-content/60">
				{data.lists.length === 1
					? m.smartlists_ownerMetaOneShort({ role: roleLabel })
					: m.smartlists_ownerMetaManyShort({ role: roleLabel, count: data.lists.length })}
				{#if autoAdding > 0}
					· {m.smartlists_ownerAutoAdding({ count: autoAdding })}
				{/if}
			</p>
		</div>
		<button
			class="btn ml-auto gap-2 btn-primary btn-sm"
			onclick={() => goto(resolvePath(`/smartlists/new?owner=${data.owner.id}`))}
		>
			<Plus class="h-4 w-4" />
			{m.smartlists_userNewList({ name: data.owner.name })}
		</button>
	</div>

	{#if data.lists.length === 0}
		<div
			class="rounded-2xl border border-dashed border-base-content/20 bg-base-200/30 p-8 text-center"
		>
			<List class="mx-auto h-10 w-10 text-base-content/30" />
			<p class="mt-2 text-sm text-base-content/70">
				{m.smartlists_ownerEmpty({ name: data.owner.name })}
			</p>
		</div>
	{:else}
		<div class="grid gap-4 lg:grid-cols-2">
			{#each data.lists as list (list.id)}
				<SmartListCard
					{list}
					isAdmin
					refreshing={refreshingIds.has(list.id)}
					onrefresh={refreshList}
				/>
			{/each}
		</div>
	{/if}
</div>

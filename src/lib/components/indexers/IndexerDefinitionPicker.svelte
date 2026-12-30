<script lang="ts">
	import { Search, Globe, Lock, Zap, Download } from '@lucide/svelte';
	import * as m from '#lib/paraglide/messages.js';
	import type { IndexerDefinition } from '#lib/types/indexer.js';

	interface Props {
		definitions: IndexerDefinition[];
		jackettConnected: boolean;
		prowlarrConnected: boolean;
		onSelect: (definitionId: string) => void;
		onConnectJackett: () => void;
		onConnectProwlarr: () => void;
		onCancel: () => void;
	}

	let {
		definitions,
		jackettConnected,
		prowlarrConnected,
		onSelect,
		onConnectJackett,
		onConnectProwlarr,
		onCancel
	}: Props = $props();

	let searchQuery = $state('');

	const filteredDefinitions = $derived(() => {
		const pickable = definitions.filter((d) => d.id !== 'prowlarr' && d.id !== 'jackett');
		if (!searchQuery.trim()) return pickable;
		const query = searchQuery.toLowerCase();
		return pickable.filter(
			(d) =>
				d.name.toLowerCase().includes(query) ||
				d.description?.toLowerCase().includes(query) ||
				d.id.toLowerCase().includes(query)
		);
	});

	const groupedDefinitions = $derived(() => {
		const filtered = filteredDefinitions();
		return {
			public: filtered.filter((d) => d.type === 'public' && d.protocol !== 'streaming'),
			private: filtered.filter(
				(d) => (d.type === 'private' || d.type === 'semi-private') && d.protocol !== 'streaming'
			),
			streaming: filtered.filter((d) => d.protocol === 'streaming')
		};
	});
</script>

<div class="space-y-4">
	<!-- Search -->
	<div class="form-control">
		<div class="group relative">
			<Search
				class="absolute top-1/2 left-3 z-1 h-4 w-4 -translate-y-1/2 text-base-content/60 transition-colors group-focus-within:text-primary"
			/>
			<input
				type="text"
				class="input w-full rounded-full border-base-content/20 bg-base-200/60 pr-4 pl-10 transition-all duration-200 placeholder:text-base-content/60 hover:bg-base-200 focus:border-primary/50 focus:bg-base-200 focus:ring-1 focus:ring-primary/20 focus:outline-none"
				placeholder={m.settings_indexers_searchPlaceholder()}
				bind:value={searchQuery}
			/>
		</div>
	</div>

	<!-- Connect an indexer manager -->
	{#if !jackettConnected || !prowlarrConnected}
		<div class="overflow-hidden rounded-lg border border-base-300">
			<div class="sticky top-0 z-10 border-b border-base-300 bg-base-200 px-4 py-2">
				<span class="flex items-center gap-2 text-sm font-medium text-base-content/70">
					<Download class="h-4 w-4" />
					{m.settings_indexers_connectManager()}
				</span>
			</div>
			{#if !jackettConnected}
				<button
					type="button"
					class="flex w-full items-center gap-4 border-b border-base-200 p-4 text-left transition-colors last:border-b-0 hover:bg-base-200"
					onclick={onConnectJackett}
				>
					<div class="rounded-lg bg-primary/10 p-2">
						<Download class="h-5 w-5 text-primary" />
					</div>
					<div class="min-w-0 flex-1">
						<span class="font-semibold">{m.settings_indexers_connectJackett()}</span>
						<p class="mt-0.5 truncate text-sm text-base-content/60">
							{m.settings_indexers_connectJackettDescription()}
						</p>
					</div>
				</button>
			{/if}
			{#if !prowlarrConnected}
				<button
					type="button"
					class="flex w-full items-center gap-4 border-b border-base-200 p-4 text-left transition-colors last:border-b-0 hover:bg-base-200"
					onclick={onConnectProwlarr}
				>
					<div class="rounded-lg bg-primary/10 p-2">
						<Download class="h-5 w-5 text-primary" />
					</div>
					<div class="min-w-0 flex-1">
						<span class="font-semibold">{m.settings_indexers_connectProwlarr()}</span>
						<p class="mt-0.5 truncate text-sm text-base-content/60">
							{m.settings_indexers_connectProwlarrDescription()}
						</p>
					</div>
				</button>
			{/if}
		</div>
	{/if}

	<!-- Definition List -->
	<div class="max-h-100 overflow-y-auto rounded-lg border border-base-300">
		{#if groupedDefinitions().public.length > 0}
			<div class="sticky top-0 z-10 border-b border-base-300 bg-base-200 px-4 py-2">
				<span class="flex items-center gap-2 text-sm font-medium text-base-content/70">
					<Globe class="h-4 w-4" />
					{m.settings_indexers_publicIndexers()}
				</span>
			</div>
			{#each groupedDefinitions().public as def (def.id)}
				<button
					type="button"
					class="flex w-full items-center gap-4 border-b border-base-200 p-4 text-left transition-colors last:border-b-0 hover:bg-base-200"
					onclick={() => onSelect(def.id)}
				>
					<div class="rounded-lg bg-success/10 p-2">
						<Globe class="h-5 w-5 text-success" />
					</div>
					<div class="min-w-0 flex-1">
						<div class="flex items-center gap-2">
							<span class="font-semibold">{def.name}</span>
							<span class="badge badge-ghost badge-xs">{def.protocol}</span>
							{#if def.isCustom}
								<span class="badge badge-ghost badge-xs">{m.common_custom()}</span>
							{/if}
						</div>
						{#if def.description}
							<p class="mt-0.5 truncate text-sm text-base-content/60">{def.description}</p>
						{/if}
					</div>
					<div class="flex flex-col items-end gap-1">
						<span class="badge badge-sm badge-success">{m.settings_indexers_badgePublic()}</span>
					</div>
				</button>
			{/each}
		{/if}

		{#if groupedDefinitions().private.length > 0}
			<div class="sticky top-0 z-10 border-b border-base-300 bg-base-200 px-4 py-2">
				<span class="flex items-center gap-2 text-sm font-medium text-base-content/70">
					<Lock class="h-4 w-4" />
					{m.settings_indexers_privateIndexers()}
				</span>
			</div>
			{#each groupedDefinitions().private as def (def.id)}
				<button
					type="button"
					class="flex w-full items-center gap-4 border-b border-base-200 p-4 text-left transition-colors last:border-b-0 hover:bg-base-200"
					onclick={() => onSelect(def.id)}
				>
					<div class="rounded-lg bg-warning/10 p-2">
						<Lock class="h-5 w-5 text-warning" />
					</div>
					<div class="min-w-0 flex-1">
						<div class="flex items-center gap-2">
							<span class="font-semibold">{def.name}</span>
							<span class="badge badge-ghost badge-xs">{def.protocol}</span>
							{#if def.isCustom}
								<span class="badge badge-ghost badge-xs">{m.common_custom()}</span>
							{/if}
						</div>
						{#if def.description}
							<p class="mt-0.5 truncate text-sm text-base-content/60">{def.description}</p>
						{/if}
					</div>
					<div class="flex flex-col items-end gap-1">
						<span class="badge badge-sm badge-warning">{m.settings_indexers_badgePrivate()}</span>
						{#if def.settings && def.settings.length > 0}
							<span class="badge badge-ghost badge-xs">
								{m.settings_indexers_badgeAuthRequired()}
							</span>
						{/if}
					</div>
				</button>
			{/each}
		{/if}

		{#if groupedDefinitions().streaming.length > 0}
			<div class="sticky top-0 z-10 border-b border-base-300 bg-base-200 px-4 py-2">
				<span class="flex items-center gap-2 text-sm font-medium text-base-content/70">
					<Zap class="h-4 w-4" />
					{m.settings_indexers_streamingIndexers()}
				</span>
			</div>
			{#each groupedDefinitions().streaming as def (def.id)}
				<button
					type="button"
					class="flex w-full items-center gap-4 border-b border-base-200 p-4 text-left transition-colors last:border-b-0 hover:bg-base-200"
					onclick={() => onSelect(def.id)}
				>
					<div class="rounded-lg bg-info/10 p-2">
						<Zap class="h-5 w-5 text-info" />
					</div>
					<div class="min-w-0 flex-1">
						<div class="flex items-center gap-2">
							<span class="font-semibold">{def.name}</span>
							<span class="badge badge-ghost badge-xs">{m.settings_indexers_badgeStreaming()}</span>
							{#if def.isCustom}
								<span class="badge badge-ghost badge-xs">{m.common_custom()}</span>
							{/if}
						</div>
						{#if def.description}
							<p class="mt-0.5 truncate text-sm text-base-content/60">{def.description}</p>
						{/if}
					</div>
					<div class="flex flex-col items-end gap-1">
						<span class="badge badge-sm badge-info">{m.settings_indexers_badgeStreaming()}</span>
					</div>
				</button>
			{/each}
		{/if}

		{#if filteredDefinitions().length === 0}
			<div class="p-8 text-center text-base-content/60">
				{m.settings_indexers_noIndexersMatch({ query: searchQuery })}
			</div>
		{/if}
	</div>

	<p class="text-center text-sm text-base-content/60">
		{m.settings_indexers_indexersAvailable({
			count: definitions.filter((d) => d.id !== 'prowlarr' && d.id !== 'jackett').length
		})}
	</p>
</div>

<div class="modal-action">
	<button class="btn btn-ghost" onclick={onCancel}>{m.action_cancel()}</button>
</div>

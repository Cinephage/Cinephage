<script lang="ts">
	import { ChevronRight, Search } from '@lucide/svelte';
	import type { AdminGroup } from '#lib/components/settings/admin-ia.js';
	import * as m from '#lib/paraglide/messages.js';
	import { resolvePath } from '#lib/utils/routing.js';

	let { groups }: { groups: AdminGroup[] } = $props();

	let query = $state('');
	const needle = $derived(query.trim().toLowerCase());

	const filteredGroups = $derived(
		groups
			.map((group) => ({
				...group,
				destinations: group.destinations.filter((destination) => {
					if (!needle) return true;
					return (
						destination.label().toLowerCase().includes(needle) ||
						destination.description().toLowerCase().includes(needle) ||
						group.label().toLowerCase().includes(needle)
					);
				})
			}))
			.filter((group) => group.destinations.length > 0)
	);

	const matchCount = $derived(
		filteredGroups.reduce((total, group) => total + group.destinations.length, 0)
	);
</script>

<div class="mb-5 max-w-2xl">
	<label class="input w-full">
		<Search class="h-4 w-4 text-base-content/60" />
		<input
			type="search"
			class="grow"
			placeholder={m.settings_ia_searchPlaceholder()}
			bind:value={query}
			autocomplete="off"
		/>
	</label>
</div>

{#if matchCount === 0}
	<div class="rounded-xl border border-base-300 bg-base-200 p-8 text-center">
		<p class="text-sm text-base-content/60">{m.settings_ia_noResults()}</p>
	</div>
{:else}
	<div class="gap-4 xl:columns-2 min-[112rem]:columns-3">
		{#each filteredGroups as group (group.id)}
			<section class="card mb-4 break-inside-avoid bg-base-200">
				<div class="card-body gap-1 p-3 sm:p-4">
					<div class="flex items-baseline justify-between gap-3 px-2 pb-2">
						<h2 class="text-sm font-bold">{group.label()}</h2>
						<span class="text-xs text-base-content/60">
							{group.destinations.length}
						</span>
					</div>
					<div class="flex flex-col">
						{#each group.destinations as destination (destination.href)}
							<a
								href={resolvePath(destination.href)}
								class="group flex items-center gap-3 rounded-lg px-2 py-2 transition-colors hover:bg-base-300/60"
							>
								<span
									class="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-base-100 text-base-content/70 group-hover:bg-primary/10 group-hover:text-primary"
								>
									<destination.icon class="h-4 w-4" />
								</span>
								<span class="min-w-0 flex-1">
									<span class="block text-sm font-medium">{destination.label()}</span>
									<span class="mt-0.5 block text-xs leading-snug text-base-content/60">
										{destination.description()}
									</span>
								</span>
								<ChevronRight
									class="h-4 w-4 shrink-0 text-base-content/60 transition-transform group-hover:translate-x-0.5 group-hover:text-primary"
								/>
							</a>
						{/each}
					</div>
				</div>
			</section>
		{/each}
	</div>
{/if}

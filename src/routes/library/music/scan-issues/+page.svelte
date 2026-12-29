<script lang="ts">
	import { withBase } from '#lib/paths.js';
	import * as m from '#lib/paraglide/messages.js';
	import { EighthNotes, Search, X } from '@lucide/svelte';
	import { resolve } from '$app/paths';
	import { NotificationBell } from '#lib/components/requests/index.js';
	import type { PageData } from './$types.js';

	let { data }: { data: PageData } = $props();

	let ignoredIds = $state<string[]>([]);
	const issues = $derived(data.issues.filter((issue) => !ignoredIds.includes(issue.id)));
	let ignoring = $state<string | null>(null);

	async function ignore(id: string) {
		ignoring = id;
		try {
			const response = await fetch(withBase(`/api/music/scan-issues/${id}`), { method: 'DELETE' });
			if (response.ok) ignoredIds = [...ignoredIds, id];
		} finally {
			ignoring = null;
		}
	}
</script>

<svelte:head>
	<title>{m.music_scanIssuesTitle()} - Cinephage</title>
</svelte:head>

<div class="space-y-6">
	<div class="flex items-center justify-between gap-3">
		<div>
			<h1 class="text-2xl font-bold">{m.music_scanIssuesTitle()}</h1>
			<p class="mt-1 text-sm text-base-content/70">{m.music_scanIssuesHint()}</p>
		</div>
		<!-- Desktop only: mobile already has a bell inline in its own app-bar
		     header (see root +layout.svelte). -->
		<div class="hidden items-center lg:flex">
			<div class="mx-1 h-7 w-px bg-base-content/15"></div>
			<NotificationBell />
		</div>
	</div>

	{#if issues.length === 0}
		<div class="card bg-base-200">
			<div class="card-body items-center py-12 text-center">
				<EighthNotes class="h-12 w-12 text-base-content/20" />
				<p class="text-base-content/60">{m.music_scanIssuesEmpty()}</p>
				<a href={resolve('library/music')} class="btn btn-ghost btn-sm">
					{m.nav_music()}
				</a>
			</div>
		</div>
	{:else}
		<ul class="divide-y divide-base-content/10">
			{#each issues as issue (issue.id)}
				<li
					class="grid items-center gap-x-6 gap-y-1 py-3 first:pt-0 sm:grid-cols-[minmax(0,1fr)_auto] xl:grid-cols-[minmax(0,1.5fr)_minmax(0,1fr)_minmax(0,1fr)_auto]"
				>
					<p class="truncate font-mono text-sm" title={issue.folder}>{issue.folder}</p>
					<p class="text-sm text-base-content/70 sm:col-start-1 xl:col-start-auto">
						{issue.artistName ?? '-'} · {issue.albumTitle ?? '-'}
					</p>
					<p class="text-xs text-warning sm:col-start-1 xl:col-start-auto">{issue.reason}</p>
					<div class="flex gap-2 sm:col-start-2 sm:row-start-1 xl:col-start-4">
						<a
							class="btn gap-1.5 btn-ghost btn-sm"
							href="{resolve('library/music')}?q={encodeURIComponent(
								[issue.artistName, issue.albumTitle].filter(Boolean).join(' ')
							)}"
						>
							<Search class="h-3.5 w-3.5" />
							{m.music_scanIssuesSearch()}
						</a>
						<button
							class="btn gap-1.5 btn-ghost btn-sm"
							disabled={ignoring === issue.id}
							onclick={() => ignore(issue.id)}
						>
							<X class="h-3.5 w-3.5" />
							{m.music_scanIssuesIgnore()}
						</button>
					</div>
				</li>
			{/each}
		</ul>
	{/if}
</div>

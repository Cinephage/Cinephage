<script lang="ts">
	import { Info, TriangleAlert } from '@lucide/svelte';
	import * as m from '#lib/paraglide/messages.js';
	import { resolvePath } from '#lib/utils/routing.js';
	import type { ImportWait } from '#lib/server/arr-import/imported-files.js';

	let { wait }: { wait: ImportWait } = $props();

	const failed = $derived(wait.folders.some((folder) => folder.failed));
</script>

<div class="alert items-start {failed ? 'alert-warning' : 'alert-info'}" role="status">
	{#if failed}
		<TriangleAlert class="h-5 w-5 shrink-0" />
	{:else}
		<Info class="h-5 w-5 shrink-0" />
	{/if}
	<div class="min-w-0 space-y-1 text-sm">
		<p class="font-medium">{m.activity_searches_importWaitTitle()}</p>
		<p>{m.activity_searches_importWaitReason()}</p>
		{#if wait.folders.length > 0}
			<ul class="list-disc pl-5">
				{#each wait.folders as folder (folder.id)}
					<li class="wrap-anywhere">
						<span class="font-medium">{folder.name}</span> ({folder.path}):
						{#if !folder.failed}
							{m.activity_searches_importWaitPending()}
						{:else if folder.error}
							{m.activity_searches_importWaitFailed({ error: folder.error })}
						{:else}
							{m.activity_searches_importWaitInterrupted()}
						{/if}
					</li>
				{/each}
			</ul>
		{/if}
		{#if failed}
			<p>{m.activity_searches_importWaitFix()}</p>
			<a class="link" href={resolvePath('/settings/library/libraries?tab=folders')}>
				{m.nav_rootFolders()}
			</a>
		{/if}
	</div>
</div>

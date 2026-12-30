<script lang="ts">
	import type { Snippet } from 'svelte';

	interface Props {
		/** Section heading */
		title: string;
		/** Optional small badge shown next to the heading (e.g. "WIP") */
		titleBadge?: string;
		/** Optional description below heading */
		description?: string;
		/** Optional action area rendered to the right of the heading */
		actions?: Snippet;
		/** Section content */
		children: Snippet;
		/**
		 * 'split' (default) puts the heading beside the content, for forms.
		 * 'flat' stacks them, for tables and long lists that need the full width.
		 * 'card' stacks them in a card, for tiles laid out in a grid.
		 */
		variant?: 'split' | 'flat' | 'card';
		/**
		 * On wide screens, lays the sections of the page in two columns and starts the
		 * second one here. Set it on one 'split' section per page, about half way down.
		 */
		startsSecondColumn?: boolean;
		/** Extra classes for the outer container */
		class?: string;
	}

	let {
		title,
		titleBadge,
		description,
		actions,
		children,
		variant = 'split',
		startsSecondColumn = false,
		class: className = ''
	}: Props = $props();
</script>

{#snippet heading()}
	<div class="min-w-0">
		<div class="flex items-center gap-2">
			<h2 class="text-lg font-semibold">{title}</h2>
			{#if titleBadge}
				<span class="badge badge-sm badge-warning">{titleBadge}</span>
			{/if}
		</div>
		{#if description}
			<p class="mt-1 max-w-prose text-sm text-base-content/70">{description}</p>
		{/if}
	</div>
{/snippet}

{#snippet stacked()}
	<div class="mb-4 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
		{@render heading()}
		{#if actions}
			<div class="flex shrink-0 flex-wrap items-center gap-2">
				{@render actions()}
			</div>
		{/if}
	</div>
	{@render children()}
{/snippet}

{#if variant === 'card'}
	<div class="card bg-base-200 {className}">
		<div class="card-body gap-0">{@render stacked()}</div>
	</div>
{:else if variant === 'flat'}
	<section class="settings-section {className}">{@render stacked()}</section>
{:else}
	<section
		class="settings-section settings-split grid items-start gap-x-12 gap-y-5 xl:grid-cols-[minmax(0,17rem)_minmax(0,1fr)] {startsSecondColumn
			? 'settings-second-column'
			: ''} {className}"
	>
		<div class="space-y-3">
			{@render heading()}
			{#if actions}
				<div class="flex flex-wrap items-center gap-2">
					{@render actions()}
				</div>
			{/if}
		</div>
		<div class="flex max-w-4xl min-w-0 flex-col gap-4 text-sm">
			{@render children()}
		</div>
	</section>
{/if}

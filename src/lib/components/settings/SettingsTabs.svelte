<script lang="ts">
	import type { Component } from 'svelte';
	import { resolvePath } from '#lib/utils/routing.js';

	export interface SettingsTab {
		id: string;
		label: string;
		icon?: Component;
		count?: string | number;
		/** When set, the tab is a link to another page rather than an in-page switcher. */
		href?: string;
	}

	interface Props {
		tabs: SettingsTab[];
		active: string;
		onSelect?: (id: string) => void;
		ariaLabel?: string;
	}

	let { tabs, active, onSelect, ariaLabel }: Props = $props();
</script>

<div class="max-w-full overflow-x-auto">
	<div
		class="tabs-box tabs w-max max-w-full flex-nowrap bg-base-200 p-1"
		role="tablist"
		aria-label={ariaLabel}
	>
		{#each tabs as tab (tab.id)}
			{#if tab.href}
				<a
					role="tab"
					aria-selected={active === tab.id}
					href={resolvePath(tab.href)}
					class="tab shrink-0 flex-nowrap gap-1.5 whitespace-nowrap {active === tab.id
						? 'tab-active font-semibold'
						: 'text-base-content/70'}"
				>
					{#if tab.icon}
						<tab.icon class="h-4 w-4" />
					{/if}
					{tab.label}
					{#if tab.count !== undefined}
						<span class="badge badge-ghost badge-sm">{tab.count}</span>
					{/if}
				</a>
			{:else}
				<button
					type="button"
					role="tab"
					aria-selected={active === tab.id}
					class="tab shrink-0 flex-nowrap gap-1.5 whitespace-nowrap {active === tab.id
						? 'tab-active font-semibold'
						: 'text-base-content/70'}"
					onclick={() => onSelect?.(tab.id)}
				>
					{#if tab.icon}
						<tab.icon class="h-4 w-4" />
					{/if}
					{tab.label}
					{#if tab.count !== undefined}
						<span class="badge badge-ghost badge-sm">{tab.count}</span>
					{/if}
				</button>
			{/if}
		{/each}
	</div>
</div>

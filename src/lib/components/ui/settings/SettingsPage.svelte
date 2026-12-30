<script lang="ts">
	import type { Snippet } from 'svelte';
	import { ArrowLeft, ChevronRight } from '@lucide/svelte';
	import { page } from '$app/state';
	import { resolvePath } from '#lib/utils/routing.js';
	import * as m from '#lib/paraglide/messages.js';
	import { NotificationBell } from '#lib/components/requests/index.js';
	import { adminCrumbs } from '#lib/components/settings/admin-ia.js';

	interface Props {
		/** Page title */
		title: string;
		/** Optional subtitle/description */
		subtitle?: string;
		/** Optional link back to a parent page, rendered above the title. */
		backHref?: string;
		/** Label for the back link's target (used in "Back to {name}"); defaults to the page title. */
		backLabel?: string;
		/** Optional action area (e.g. Add button) rendered right of the title */
		actions?: Snippet;
		/** Whether to show the notification bell in the header (desktop only) */
		showNotificationBell?: boolean;
		/** Main page content */
		children: Snippet;
	}

	let {
		title,
		subtitle,
		backHref,
		backLabel,
		actions,
		showNotificationBell = false,
		children
	}: Props = $props();

	const crumbs = $derived(adminCrumbs(page.url.pathname));
</script>

<div class="w-full">
	{#if crumbs.length > 0}
		<nav class="mb-2 flex flex-wrap items-center gap-1 text-sm text-base-content/60">
			{#each crumbs as crumb, index (index)}
				{#if index > 0}
					<ChevronRight class="h-3.5 w-3.5 text-base-content/30" />
				{/if}
				{#if crumb.href && index < crumbs.length - 1}
					<a class="link link-hover" href={resolvePath(crumb.href)}>{crumb.label}</a>
				{:else}
					<span class={index === crumbs.length - 1 ? 'font-medium text-base-content/80' : ''}>
						{crumb.label}
					</span>
				{/if}
			{/each}
		</nav>
	{:else if backHref}
		<a href={resolvePath(backHref)} class="btn mb-2 gap-1.5 btn-ghost text-base-content/60 btn-sm">
			<ArrowLeft class="h-4 w-4" />
			{m.library_backTo({ name: backLabel ?? title })}
		</a>
	{/if}
	<div class="mb-6 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
		<div class="min-w-0">
			<h1 class="text-2xl font-bold">{title}</h1>
			{#if subtitle}
				<p class="mt-1 text-sm text-base-content/70">{subtitle}</p>
			{/if}
		</div>
		<div class="flex flex-wrap items-center gap-2 sm:shrink-0 sm:justify-end">
			{#if actions}{@render actions()}{/if}
			{#if showNotificationBell}
				<!-- Desktop only: mobile already has a bell inline in its own
				     app-bar header (see root +layout.svelte). -->
				<div class="hidden items-center lg:flex">
					<div class="mx-1 h-7 w-px bg-base-content/15"></div>
					<NotificationBell />
				</div>
			{/if}
		</div>
	</div>

	<div class="settings-flow space-y-8">
		{@render children()}
	</div>
</div>

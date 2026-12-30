<script lang="ts">
	import { stripBase } from '#lib/paths.js';
	import { resolvePath } from '#lib/utils/routing.js';
	import { page } from '$app/state';

	interface NavItem {
		href: string;
		label: string;
		icon: typeof import('@lucide/svelte').Search;
	}

	interface Props {
		navItems: NavItem[];
		ariaLabel?: string;
	}

	let { navItems, ariaLabel }: Props = $props();

	function isActive(href: string): boolean {
		const path = stripBase(page.url.pathname);
		return path === href || path.startsWith(`${href}/`);
	}
</script>

<div class="max-w-full overflow-x-auto">
	<div
		class="tabs-box tabs w-max max-w-full flex-nowrap bg-base-200 p-1"
		role="tablist"
		aria-label={ariaLabel}
	>
		{#each navItems as item (item.href)}
			{const Icon = $derived(item.icon)}
			<a
				href={resolvePath(item.href)}
				role="tab"
				aria-selected={isActive(item.href)}
				class="tab shrink-0 flex-nowrap gap-1.5 whitespace-nowrap {isActive(item.href)
					? 'tab-active font-semibold'
					: 'text-base-content/70'}"
			>
				<Icon class="h-4 w-4" />
				{item.label}
			</a>
		{/each}
	</div>
</div>

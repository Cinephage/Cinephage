<script lang="ts">
	import { ArrowLeft, ChevronDown, MoreHorizontal } from '@lucide/svelte';
	import * as m from '#lib/paraglide/messages.js';
	import { resolvePath } from '#lib/utils/routing.js';
	import type { DetailAction } from './detail-actions.js';
	import { blurOnEscape } from '#lib/actions/dismissable.js';
	import { NotificationBell } from '#lib/components/requests/index.js';

	interface Props {
		backHref: string;
		/** Null shows a plain "Back", for pages that return to wherever the user was. */
		backLabel: string | null;
		actions?: DetailAction[];
		menu?: DetailAction[];
		onBack?: (event: MouseEvent) => void;
	}

	let { backHref, backLabel, actions = [], menu = [], onBack }: Props = $props();

	const TONE: Record<string, string> = {
		success: 'text-success',
		error: 'text-error',
		primary: 'text-primary',
		default: 'text-base-content/55'
	};

	function buttonTone(action: DetailAction): string {
		if (action.emphasis === 'primary') return 'btn-primary';
		if (action.active) return 'btn-ghost ' + TONE[action.tone ?? 'success'];
		return 'btn-ghost';
	}
</script>

<div class="flex items-center justify-between gap-2">
	<a
		href={resolvePath(backHref)}
		onclick={onBack}
		class="btn gap-1.5 btn-ghost text-base-content/60 btn-sm"
	>
		<ArrowLeft size={16} />
		<span class="sm:inline">
			{backLabel === null ? m.action_back() : m.library_backTo({ name: backLabel })}
		</span>
	</a>

	<div class="flex shrink-0 items-center gap-1 sm:gap-2">
		{#each actions as action (action.key)}
			{const Icon = $derived(action.icon)}
			{#if action.href}
				<a
					class="btn hidden gap-1.5 btn-ghost btn-sm sm:flex"
					href={action.href}
					target="_blank"
					rel="noreferrer"
				>
					<Icon size={14} />
					{action.label}
				</a>
			{:else if action.iconOnly}
				<button
					class="btn hidden btn-sm disabled:pointer-events-auto disabled:cursor-not-allowed sm:flex {buttonTone(
						action
					)}"
					title={action.label}
					aria-label={action.label}
					disabled={action.disabled || action.busy}
					onclick={() => action.onSelect?.()}
				>
					{#if action.busy}
						<span class="loading loading-xs loading-spinner"></span>
					{:else}
						<Icon size={16} />
					{/if}
				</button>
			{:else if action.dropdown?.length}
				<!-- Opens a menu of equivalent ways to do the job instead of doing
				     one of its own - same shape as the library list's "Monitoring"
				     dropdown. -->
				<!-- svelte-ignore a11y_no_static_element_interactions -->
				<div class="dropdown dropdown-end hidden sm:block" onkeydown={blurOnEscape}>
					<div
						tabindex="0"
						role="button"
						class="btn gap-1.5 btn-sm {buttonTone(action)}"
						aria-label={action.label}
					>
						<Icon size={14} />
						{action.label}
						<ChevronDown size={14} />
					</div>
					<!-- svelte-ignore a11y_no_noninteractive_tabindex -->
					<ul
						tabindex="0"
						class="dropdown-content menu z-50 w-56 rounded-box border border-base-content/10 bg-base-200 p-2 shadow-lg"
					>
						{#each action.dropdown as entry (entry.key)}
							{const MenuIcon = $derived(entry.icon)}
							<li>
								<button disabled={entry.disabled || entry.busy} onclick={() => entry.onSelect?.()}>
									<MenuIcon size={16} />
									{entry.label}
								</button>
							</li>
						{/each}
					</ul>
				</div>
			{:else}
				<button
					class="btn hidden gap-1.5 btn-sm sm:flex {buttonTone(action)}"
					disabled={action.disabled || action.busy}
					onclick={() => action.onSelect?.()}
				>
					{#if action.busy}
						<span class="loading loading-xs loading-spinner"></span>
					{:else}
						<Icon size={14} />
					{/if}
					{action.label}
					{#if action.badge}
						<span class="badge badge-sm">{action.badge}</span>
					{/if}
				</button>
			{/if}
		{/each}

		{#if menu.length > 0}
			<!-- Catches Escape from the trigger or the menu; both are focusable. -->
			<!-- svelte-ignore a11y_no_static_element_interactions -->
			<div class="dropdown dropdown-end hidden sm:block" onkeydown={blurOnEscape}>
				<button tabindex="0" class="btn btn-ghost btn-sm">
					<MoreHorizontal size={18} />
				</button>
				<!-- svelte-ignore a11y_no_noninteractive_tabindex -->
				<ul
					tabindex="0"
					class="dropdown-content menu z-50 w-56 rounded-box border border-base-content/10 bg-base-200 p-2 shadow-lg"
				>
					{#each menu as entry (entry.key)}
						{const MenuIcon = $derived(entry.icon)}
						<li>
							{#if entry.href}
								<a href={entry.href} target="_blank" rel="noreferrer">
									<MenuIcon size={16} />
									{entry.label}
								</a>
							{:else}
								<button
									class={entry.tone === 'error' ? 'text-error' : ''}
									disabled={entry.disabled || entry.busy}
									onclick={() => entry.onSelect?.()}
								>
									<MenuIcon size={16} />
									{entry.label}
								</button>
							{/if}
						</li>
					{/each}
				</ul>
			</div>
		{/if}

		<!-- Desktop only: mobile already has a bell inline in its own app-bar
		     header (see root +layout.svelte). -->
		<div class="hidden items-center lg:flex">
			<div class="mx-1 h-7 w-px bg-base-content/15"></div>
			<NotificationBell />
		</div>
	</div>
</div>

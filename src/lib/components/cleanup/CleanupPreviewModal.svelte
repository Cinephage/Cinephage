<script lang="ts">
	import { onMount } from 'svelte';
	import { Loader2 } from '@lucide/svelte';
	import * as m from '#lib/paraglide/messages.js';
	import { ModalWrapper, ModalHeader } from '#lib/components/ui/modal/index.js';
	import { formatBytes, formatDisplayDateShort } from '#lib/utils/format.js';
	import { previewCleanup } from '#lib/api/cleanup.js';
	import type { CleanupMatch, CleanupRule } from '#lib/shared/cleanup.js';
	import { BLOCKER_LABELS } from './labels.js';

	interface Props {
		rule: CleanupRule;
		saving: boolean;
		/** Given for a rule that is off: turns it on. */
		onEnable?: () => void;
		onClose: () => void;
	}

	let { rule, saving, onEnable, onClose }: Props = $props();

	const SHOWN = 200;

	let matches = $state.raw<CleanupMatch[] | null>(null);
	let failure = $state<string | null>(null);

	const deleted = $derived((matches ?? []).filter(({ blocker }) => blocker === null));
	const spared = $derived((matches ?? []).filter(({ blocker }) => blocker !== null));
	const freed = $derived(deleted.reduce((total, { size }) => total + size, 0));

	onMount(async () => {
		try {
			matches = await previewCleanup({
				scope: rule.scope,
				condition: rule.condition,
				days: rule.days,
				action: rule.action,
				libraryId: rule.libraryId
			});
		} catch (error) {
			failure = error instanceof Error ? error.message : String(error);
		}
	});
</script>

{#snippet list(titles: CleanupMatch[])}
	<ul class="max-h-64 divide-y divide-base-content/10 overflow-y-auto text-sm">
		{#each titles.slice(0, SHOWN) as match (match.targetId)}
			<li class="flex flex-wrap items-baseline gap-x-3 py-1.5">
				<span class="min-w-0 flex-1 truncate">{match.title}</span>
				<span class="text-xs text-base-content/60">
					{#if match.blocker}
						{BLOCKER_LABELS[match.blocker]()}
					{:else}
						{#if match.lastPlayedAt}
							{m.cleanup_lastPlayed({ date: formatDisplayDateShort(match.lastPlayedAt) })} ·
						{/if}
						{formatBytes(match.size)}
					{/if}
				</span>
			</li>
		{/each}
		{#if titles.length > SHOWN}
			<li class="py-1.5 text-xs text-base-content/60">
				{m.cleanup_andMore({ count: titles.length - SHOWN })}
			</li>
		{/if}
	</ul>
{/snippet}

<ModalWrapper open {onClose} maxWidth="2xl" labelledBy="cleanup-preview-title">
	<ModalHeader id="cleanup-preview-title" title={rule.name} {onClose} />
	<div class="space-y-4" aria-live="polite">
		{#if failure}
			<p class="text-sm text-error">{failure}</p>
			<p class="text-sm text-base-content/60">{m.cleanup_previewFailed()}</p>
		{:else if !matches}
			<p class="flex items-center gap-2 text-sm text-base-content/60">
				<Loader2 class="h-4 w-4 animate-spin" />
				{m.cleanup_previewLoading()}
			</p>
		{:else}
			<section>
				<h4 class="text-sm font-semibold">
					{m.cleanup_previewDeleted({ count: deleted.length, size: formatBytes(freed) })}
				</h4>
				{#if deleted.length === 0}
					<p class="text-sm text-base-content/60">{m.cleanup_previewNothing()}</p>
				{:else}
					{@render list(deleted)}
				{/if}
			</section>
			{#if spared.length > 0}
				<section>
					<h4 class="text-sm font-semibold">{m.cleanup_previewSpared({ count: spared.length })}</h4>
					{@render list(spared)}
				</section>
			{/if}
			{#if onEnable}
				<p class="text-sm text-base-content/70">
					{m.cleanup_enableHelp({ days: rule.graceDays })}
				</p>
			{/if}
		{/if}
	</div>
	<div class="modal-action">
		<button class="btn btn-ghost" onclick={onClose}>
			{onEnable ? m.action_cancel() : m.action_close()}
		</button>
		{#if onEnable}
			<button class="btn btn-error" disabled={!matches || saving} onclick={onEnable}>
				{#if saving}<Loader2 class="h-4 w-4 animate-spin" />{/if}
				{m.cleanup_enable()}
			</button>
		{/if}
	</div>
</ModalWrapper>

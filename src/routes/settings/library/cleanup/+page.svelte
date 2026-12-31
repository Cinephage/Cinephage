<script lang="ts">
	import { onMount } from 'svelte';
	import { Eye, Loader2, Pencil, Plus, Trash2 } from '@lucide/svelte';
	import * as m from '#lib/paraglide/messages.js';
	import { SettingsPage, SettingsSection } from '#lib/components/ui/settings/index.js';
	import { ConfirmationModal } from '#lib/components/ui/modal/index.js';
	import CleanupPreviewModal from '#lib/components/cleanup/CleanupPreviewModal.svelte';
	import CleanupRuleModal from '#lib/components/cleanup/CleanupRuleModal.svelte';
	import { describeMatch } from '#lib/components/cleanup/labels.js';
	import { toasts } from '#lib/stores/toast.svelte.js';
	import { formatBytes, formatDisplayDateShort } from '#lib/utils/format.js';
	import { resolvePath } from '#lib/utils/routing.js';
	import {
		createCleanupRule,
		deleteCleanupRule,
		getCleanupOverview,
		runCleanup,
		setCleanupKept,
		setCleanupRuleEnabled,
		updateCleanupRule
	} from '#lib/api/cleanup.js';
	import type {
		CleanupItem,
		CleanupOverview,
		CleanupRule,
		CleanupRuleInput
	} from '#lib/shared/cleanup.js';

	let overview = $state.raw<CleanupOverview | null>(null);
	let busy = $state(false);
	let editing = $state.raw<{ rule: CleanupRule | null } | null>(null);
	let previewing = $state.raw<{ rule: CleanupRule; enable: boolean } | null>(null);
	let deleting = $state.raw<CleanupRule | null>(null);

	onMount(() => void load());

	const showError = (error: unknown) =>
		toasts.error(error instanceof Error ? error.message : String(error));

	async function load() {
		try {
			overview = await getCleanupOverview();
		} catch (error) {
			showError(error);
		}
	}

	async function run(action: () => Promise<unknown>) {
		busy = true;
		try {
			await action();
		} catch (error) {
			showError(error);
		} finally {
			await load();
			busy = false;
		}
	}

	const save = (input: CleanupRuleInput) =>
		run(async () => {
			const rule = editing?.rule;
			if (rule) await updateCleanupRule(rule.id, input);
			else await createCleanupRule(input);
			editing = null;
		});

	/** A rule is only turned on from the list of what it would delete. */
	function toggle(event: Event & { currentTarget: HTMLInputElement }, rule: CleanupRule) {
		event.currentTarget.checked = rule.enabled;
		if (rule.enabled) void run(() => setCleanupRuleEnabled(rule.id, false));
		else previewing = { rule, enable: true };
	}

	const enable = (rule: CleanupRule) =>
		run(async () => {
			await setCleanupRuleEnabled(rule.id, true);
			previewing = null;
			// Announces the titles right away; the first ones go after the waiting time.
			await runCleanup();
		});

	const remove = (rule: CleanupRule) =>
		run(async () => {
			await deleteCleanupRule(rule.id);
			deleting = null;
		});

	const kindOf = (item: CleanupItem) => (item.kind === 'movie' ? 'movie' : 'series');
	const pageOf = (kind: 'movie' | 'series', id: string) =>
		resolvePath(`/library/${kind === 'movie' ? 'movie' : 'tv'}/${id}`);
</script>

<svelte:head>
	<title>{m.cleanup_title()} - Cinephage</title>
</svelte:head>

<SettingsPage title={m.cleanup_title()} subtitle={m.cleanup_subtitle()}>
	<SettingsSection
		variant="flat"
		title={m.cleanup_rules()}
		description={m.cleanup_rulesDescription()}
	>
		{#snippet actions()}
			<button
				class="btn gap-1.5 btn-primary btn-sm"
				disabled={!overview}
				onclick={() => (editing = { rule: null })}
			>
				<Plus class="h-4 w-4" />
				{m.cleanup_addRule()}
			</button>
		{/snippet}

		{#if !overview}
			<div class="flex items-center gap-2 text-sm text-base-content/60">
				<Loader2 class="h-4 w-4 animate-spin" />
				{m.common_loading()}
			</div>
		{:else}
			{#if !overview.hasMediaServer}
				<p class="mb-3 text-sm text-warning">{m.cleanup_noMediaServer()}</p>
			{/if}
			{#if overview.rules.length === 0}
				<p class="text-sm text-base-content/60">{m.cleanup_noRules()}</p>
			{:else}
				<ul class="divide-y divide-base-content/10">
					{#each overview.rules as rule (rule.id)}
						<li class="flex flex-wrap items-start gap-3 py-3 first:pt-0 last:pb-0">
							<input
								type="checkbox"
								class="toggle mt-0.5 toggle-error toggle-sm"
								checked={rule.enabled}
								disabled={busy}
								aria-label={rule.name}
								onchange={(event) => toggle(event, rule)}
							/>
							<div class="min-w-0 flex-1">
								<div class="text-sm font-medium">{rule.name}</div>
								<div class="text-xs text-base-content/60">
									{describeMatch(rule)} ·
									{rule.action === 'title' ? m.cleanup_actionTitle() : m.cleanup_actionFiles()} ·
									{m.cleanup_announced({ days: rule.graceDays })}
								</div>
							</div>
							<div class="flex gap-1">
								<button
									class="btn btn-ghost btn-xs"
									aria-label={m.cleanup_preview()}
									title={m.cleanup_preview()}
									onclick={() => (previewing = { rule, enable: false })}
								>
									<Eye class="h-3.5 w-3.5" />
								</button>
								<button
									class="btn btn-ghost btn-xs"
									disabled={busy}
									aria-label={m.action_edit()}
									title={m.action_edit()}
									onclick={() => (editing = { rule })}
								>
									<Pencil class="h-3.5 w-3.5" />
								</button>
								<button
									class="btn btn-ghost text-error btn-xs"
									disabled={busy}
									aria-label={m.action_delete()}
									title={m.action_delete()}
									onclick={() => (deleting = rule)}
								>
									<Trash2 class="h-3.5 w-3.5" />
								</button>
							</div>
						</li>
					{/each}
				</ul>
			{/if}
		{/if}
	</SettingsSection>

	{#if overview && overview.scheduled.length > 0}
		<SettingsSection
			title={m.cleanup_scheduled({ count: overview.scheduled.length })}
			description={m.cleanup_scheduledDescription()}
		>
			<ul class="max-h-96 divide-y divide-base-content/10 overflow-y-auto text-sm">
				{#each overview.scheduled as item (item.id)}
					<li class="flex flex-wrap items-center gap-x-3 py-1.5">
						<a class="min-w-0 flex-1 truncate link-hover" href={pageOf(kindOf(item), item.mediaId)}>
							{item.title}
						</a>
						<span class="text-xs text-base-content/60">
							{formatDisplayDateShort(item.dueAt)} · {formatBytes(item.size)}
						</span>
						<button
							class="btn btn-ghost btn-xs"
							disabled={busy}
							onclick={() => run(() => setCleanupKept(kindOf(item), item.mediaId, true))}
						>
							{item.kind === 'episode' ? m.cleanup_keepSeries() : m.cleanup_keep()}
						</button>
					</li>
				{/each}
			</ul>
		</SettingsSection>
	{/if}

	{#if overview && overview.keeps.length > 0}
		<SettingsSection
			title={m.cleanup_kept({ count: overview.keeps.length })}
			description={m.cleanup_keptDescription()}
		>
			<ul class="max-h-96 divide-y divide-base-content/10 overflow-y-auto text-sm">
				{#each overview.keeps as keep (keep.kind + keep.mediaId)}
					<li class="flex items-center gap-3 py-1.5">
						<a class="min-w-0 flex-1 truncate link-hover" href={pageOf(keep.kind, keep.mediaId)}>
							{keep.title}
						</a>
						<button
							class="btn btn-ghost btn-xs"
							disabled={busy}
							onclick={() => run(() => setCleanupKept(keep.kind, keep.mediaId, false))}
						>
							{m.action_remove()}
						</button>
					</li>
				{/each}
			</ul>
		</SettingsSection>
	{/if}

	{#if overview && overview.deleted.length > 0}
		<SettingsSection title={m.cleanup_deleted()} description={m.cleanup_deletedDescription()}>
			<ul class="max-h-96 divide-y divide-base-content/10 overflow-y-auto text-sm">
				{#each overview.deleted as item (item.id)}
					<li class="flex flex-wrap items-baseline gap-x-3 py-1.5">
						<span class="min-w-0 flex-1 truncate">{item.title}</span>
						<span class="text-xs text-base-content/60">
							{formatDisplayDateShort(item.deletedAt)} · {formatBytes(item.size)}
						</span>
					</li>
				{/each}
			</ul>
		</SettingsSection>
	{/if}
</SettingsPage>

{#if editing}
	<CleanupRuleModal
		rule={editing.rule}
		libraries={overview?.libraries ?? []}
		saving={busy}
		onSave={save}
		onClose={() => (editing = null)}
	/>
{/if}

{#if previewing}
	{const { rule, enable: canEnable } = $derived(previewing)}
	<CleanupPreviewModal
		{rule}
		saving={busy}
		onEnable={canEnable ? () => enable(rule) : undefined}
		onClose={() => (previewing = null)}
	/>
{/if}

<ConfirmationModal
	open={deleting !== null}
	title={m.cleanup_deleteRule()}
	message={m.cleanup_deleteRuleMessage({ name: deleting?.name ?? '' })}
	confirmLabel={m.action_delete()}
	confirmVariant="error"
	loading={busy}
	onConfirm={() => deleting && remove(deleting)}
	onCancel={() => (deleting = null)}
/>

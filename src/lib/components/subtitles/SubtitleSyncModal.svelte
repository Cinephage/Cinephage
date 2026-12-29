<script lang="ts">
	import * as m from '#lib/paraglide/messages.js';
	import {
		Loader2,
		RefreshCw,
		Clock3,
		CircleAlert,
		CheckCircle2,
		Zap,
		ChevronDown,
		ChevronRight,
		XCircle
	} from '@lucide/svelte';
	import { SvelteMap, SvelteSet } from 'svelte/reactivity';
	import ModalWrapper from '#lib/components/ui/modal/ModalWrapper.svelte';
	import { formatDisplayDateShort } from '#lib/utils/format.js';

	interface SubtitleItem {
		id: string;
		language: string;
		format?: string;
		isForced?: boolean;
		isHearingImpaired?: boolean;
		matchScore?: number | null;
		dateAdded?: string | null;
		wasSynced?: boolean;
		syncOffset?: number | null;
		label?: string;
	}

	interface SyncSettings {
		splitPenalty: number;
		noSplits: boolean;
		maxOffsetMs?: number;
	}

	type BulkSyncStatus = 'idle' | 'syncing' | 'done';
	type SubtitleSyncState = 'pending' | 'syncing' | 'success' | 'unchanged' | 'error';

	interface Props {
		open: boolean;
		title: string;
		subtitles: SubtitleItem[];
		syncingSubtitleId?: string | null;
		errorMessage?: string | null;
		onClose: () => void;
		onSync: (subtitleId: string, settings: SyncSettings) => void;
		onBulkSync?: (
			subtitleIds: string[],
			settings: SyncSettings,
			onProgress: (result: BulkSyncResult) => void,
			onComplete: () => void
		) => void;
	}

	export interface BulkSyncResult {
		subtitleId: string;
		success: boolean;
		offsetMs: number;
		unchanged?: boolean;
		error?: string;
		index: number;
		total: number;
	}

	let {
		open,
		title,
		subtitles,
		syncingSubtitleId = null,
		errorMessage = null,
		onClose,
		onSync,
		onBulkSync
	}: Props = $props();

	let splitPenalty = $state(7);
	let noSplits = $state(false);
	let maxOffsetMinutes = $state(2);

	// Bulk sync state
	let bulkSyncStatus = $state<BulkSyncStatus>('idle');
	let bulkSyncStates = new SvelteMap<string, SubtitleSyncState>();
	let bulkSyncResults = new SvelteMap<
		string,
		{ offsetMs: number; unchanged?: boolean; error?: string }
	>();
	let bulkSyncProgress = $state({ completed: 0, total: 0 });

	// Group expansion state
	let expandedGroups = new SvelteSet<string>();

	// Group subtitles by episode label
	const groupedSubtitles = $derived.by(() => {
		const groups = new SvelteMap<string, SubtitleItem[]>();

		for (const sub of subtitles) {
			const label = sub.label || m.common_unknown();
			const existing = groups.get(label) || [];
			existing.push(sub);
			groups.set(label, existing);
		}

		return groups;
	});

	// Count unsynced subtitles
	const unsyncedCount = $derived(subtitles.filter((s) => !s.wasSynced).length);

	// Reset state when modal opens
	$effect(() => {
		if (open) {
			bulkSyncStatus = 'idle';
			bulkSyncStates.clear();
			bulkSyncResults.clear();
			bulkSyncProgress = { completed: 0, total: 0 };
			// Expand all groups by default
			expandedGroups.clear();
			for (const label of groupedSubtitles.keys()) {
				expandedGroups.add(label);
			}
		}
	});

	function toggleGroup(label: string) {
		if (expandedGroups.has(label)) {
			expandedGroups.delete(label);
		} else {
			expandedGroups.add(label);
		}
	}

	function formatOffset(syncOffset?: number | null): string {
		if (syncOffset === null || syncOffset === undefined) {
			return m.settings_subtitles_notSyncedYet();
		}

		const seconds = syncOffset / 1000;
		const rounded = Math.abs(seconds) >= 10 ? seconds.toFixed(1) : seconds.toFixed(2);
		const prefix = seconds > 0 ? '+' : '';
		return `${prefix}${rounded}s`;
	}

	function offsetLimitMs(): number | undefined {
		const minutes = Number(maxOffsetMinutes);
		if (!Number.isFinite(minutes) || minutes <= 0) return undefined;
		return Math.round(minutes * 60_000);
	}

	function handleSync(subtitleId: string) {
		onSync(subtitleId, { splitPenalty, noSplits, maxOffsetMs: offsetLimitMs() });
	}

	function handleBulkSync(onlyUnsynced: boolean) {
		if (!onBulkSync) return;

		const ids = onlyUnsynced
			? subtitles.filter((s) => !s.wasSynced).map((s) => s.id)
			: subtitles.map((s) => s.id);

		if (ids.length === 0) return;

		bulkSyncStatus = 'syncing';
		bulkSyncProgress = { completed: 0, total: ids.length };

		// Initialize all as pending
		bulkSyncStates.clear();
		for (const id of ids) {
			bulkSyncStates.set(id, 'pending');
		}
		bulkSyncResults.clear();

		onBulkSync(
			ids,
			{ splitPenalty, noSplits, maxOffsetMs: offsetLimitMs() },
			(result: BulkSyncResult) => {
				// Update individual subtitle state directly (SvelteMap is reactive)
				bulkSyncStates.set(
					result.subtitleId,
					result.success ? (result.unchanged ? 'unchanged' : 'success') : 'error'
				);
				bulkSyncResults.set(result.subtitleId, {
					offsetMs: result.offsetMs,
					unchanged: result.unchanged,
					error: result.error
				});

				bulkSyncProgress = {
					completed: bulkSyncProgress.completed + 1,
					total: bulkSyncProgress.total
				};
			},
			() => {
				bulkSyncStatus = 'done';
			}
		);
	}

	function getSubtitleSyncState(subtitleId: string): SubtitleSyncState | null {
		return bulkSyncStates.get(subtitleId) ?? null;
	}

	function getGroupSyncSummary(subs: SubtitleItem[]): {
		total: number;
		synced: number;
		inProgress: boolean;
	} {
		let synced = 0;
		let inProgress = false;

		for (const sub of subs) {
			const state = getSubtitleSyncState(sub.id);
			if (state === 'syncing') inProgress = true;
			if (state === 'success' || state === 'unchanged' || (!state && sub.wasSynced)) synced++;
		}

		return { total: subs.length, synced, inProgress };
	}

	const bulkSyncSuccessCount = $derived(
		[...bulkSyncStates.values()].filter((s) => s === 'success').length
	);
	const bulkSyncUnchangedCount = $derived(
		[...bulkSyncStates.values()].filter((s) => s === 'unchanged').length
	);
	const bulkSyncErrorCount = $derived(
		[...bulkSyncStates.values()].filter((s) => s === 'error').length
	);
</script>

<ModalWrapper {open} {onClose} maxWidth="4xl" labelledBy="subtitle-sync-modal-title">
	<div class="mb-4 flex items-center justify-between gap-4">
		<div>
			<h3 id="subtitle-sync-modal-title" class="text-lg font-bold">
				{m.settings_subtitles_subtitleSync()}
			</h3>
			<p class="text-sm text-base-content/60">{title}</p>
		</div>
		<button class="btn btn-ghost btn-sm" onclick={onClose}>{m.action_close()}</button>
	</div>

	{#if errorMessage}
		<div class="mb-4 alert alert-error">
			<CircleAlert size={16} />
			<span>{errorMessage}</span>
		</div>
	{/if}

	<!-- Sync Settings -->
	<div class="mb-4 rounded-lg border border-base-300 bg-base-200/40 p-4">
		<h4 class="mb-3 text-sm font-semibold">{m.settings_subtitles_syncSettings()}</h4>

		<div class="space-y-3">
			<!-- No-splits toggle -->
			<label class="flex cursor-pointer items-center gap-3">
				<input type="checkbox" class="toggle toggle-primary toggle-sm" bind:checked={noSplits} />
				<div>
					<span class="text-sm font-medium">{m.settings_subtitles_offsetOnly()}</span>
					<p class="text-xs text-base-content/60">
						{m.settings_subtitles_offsetOnlyDesc()}
					</p>
				</div>
				{#if noSplits}
					<Zap size={14} class="ml-auto text-warning" />
				{/if}
			</label>

			<div>
				<label for="max-offset" class="text-sm font-medium">
					{m.settings_subtitles_maxOffset()}
				</label>
				<input
					id="max-offset"
					type="number"
					class="input-bordered input mt-1 w-28 input-sm"
					min="1"
					max="60"
					step="1"
					bind:value={maxOffsetMinutes}
				/>
				<p class="mt-1 text-xs text-base-content/60">
					{m.settings_subtitles_maxOffsetHint()}
				</p>
			</div>

			<!-- Split penalty slider (hidden when noSplits is on) -->
			{#if !noSplits}
				<div>
					<div class="mb-1 flex items-center justify-between">
						<label for="split-penalty" class="text-sm font-medium">
							{m.settings_subtitles_splitPenalty()}
						</label>
						<span class="font-mono text-sm text-base-content/70">{splitPenalty}</span>
					</div>
					<input
						id="split-penalty"
						type="range"
						class="range w-full range-primary range-xs"
						min="0"
						max="30"
						step="1"
						bind:value={splitPenalty}
					/>
					<div class="mt-1 flex justify-between text-xs text-base-content/60">
						<span>{m.settings_subtitles_moreSplits()}</span>
						<span>{m.settings_subtitles_splitRecommended()}</span>
						<span>{m.settings_subtitles_fewerSplits()}</span>
					</div>
				</div>
			{/if}
		</div>
	</div>

	<!-- Bulk Sync Actions -->
	{#if onBulkSync && subtitles.length > 1}
		<div class="mb-4 flex flex-wrap items-center gap-2">
			<button
				class="btn gap-2 btn-primary btn-sm"
				onclick={() => handleBulkSync(false)}
				disabled={bulkSyncStatus === 'syncing' || syncingSubtitleId !== null}
			>
				{#if bulkSyncStatus === 'syncing'}
					<Loader2 size={14} class="animate-spin" />
					{m.common_syncing()}
					{bulkSyncProgress.completed}/{bulkSyncProgress.total}...
				{:else}
					<RefreshCw size={14} />
					{m.settings_subtitles_syncAll({ count: subtitles.length })}
				{/if}
			</button>

			{#if unsyncedCount > 0 && unsyncedCount !== subtitles.length}
				<button
					class="btn gap-2 btn-outline btn-primary btn-sm"
					onclick={() => handleBulkSync(true)}
					disabled={bulkSyncStatus === 'syncing' || syncingSubtitleId !== null}
				>
					<RefreshCw size={14} />
					{m.settings_subtitles_syncUnsynced({ count: unsyncedCount })}
				</button>
			{/if}

			{#if bulkSyncStatus === 'done'}
				<div class="flex items-center gap-2 text-sm">
					{#if bulkSyncSuccessCount > 0}
						<span class="flex items-center gap-1 text-success">
							<CheckCircle2 size={14} />
							{m.settings_subtitles_syncedCount({ count: bulkSyncSuccessCount })}
						</span>
					{/if}
					{#if bulkSyncUnchangedCount > 0}
						<span class="flex items-center gap-1 text-base-content/60">
							<CheckCircle2 size={14} />
							{m.settings_subtitles_alreadyInSyncCount({ count: bulkSyncUnchangedCount })}
						</span>
					{/if}
					{#if bulkSyncErrorCount > 0}
						<span class="flex items-center gap-1 text-error">
							<XCircle size={14} />
							{m.settings_subtitles_failedCount({ count: bulkSyncErrorCount })}
						</span>
					{/if}
				</div>
			{/if}
		</div>

		<!-- Progress bar during bulk sync -->
		{#if bulkSyncStatus === 'syncing'}
			<div class="mb-4">
				<progress
					class="progress w-full progress-primary"
					value={bulkSyncProgress.completed}
					max={bulkSyncProgress.total}
				></progress>
			</div>
		{/if}
	{/if}

	{#if subtitles.length === 0}
		<div
			class="rounded-lg border border-dashed border-base-300 bg-base-200/60 p-8 text-center text-sm text-base-content/60"
		>
			{m.settings_subtitles_noSubtitlesAvailable()}
		</div>
	{:else if groupedSubtitles.size === 1}
		<!-- Single episode - no need for grouping, show flat list -->
		<div class="space-y-3">
			{#each subtitles as subtitle (subtitle.id)}
				{const syncState = $derived(getSubtitleSyncState(subtitle.id))}
				{const syncResult = $derived(bulkSyncResults.get(subtitle.id))}
				<div
					class={[
						'rounded-lg border border-base-300 bg-base-100 p-4',
						{ 'border-success': syncState === 'success', 'border-error': syncState === 'error' }
					]}
				>
					<div class="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
						<div class="space-y-2">
							<div class="flex flex-wrap items-center gap-2">
								<span class="badge badge-outline">{subtitle.language.toUpperCase()}</span>
								{#if subtitle.format}
									<span class="badge badge-ghost">{subtitle.format.toUpperCase()}</span>
								{/if}
								{#if subtitle.isForced}
									<span class="badge badge-soft badge-secondary">
										{m.settings_languages_profiles_variantForced()}
									</span>
								{/if}
								{#if subtitle.isHearingImpaired}
									<span class="badge badge-soft badge-info">
										{m.settings_languages_profiles_hi()}
									</span>
								{/if}
								{#if syncState === 'unchanged'}
									<span class="badge badge-ghost badge-soft">
										<CheckCircle2 size={12} />
										{m.settings_subtitles_alreadyInSync()}
									</span>
								{:else if syncState === 'success' || (!syncState && subtitle.wasSynced)}
									<span class="badge badge-soft badge-accent">
										<CheckCircle2 size={12} />
										{m.livetv_accountTable_syncedStatus()}
									</span>
								{/if}
								{#if syncState === 'error'}
									<span class="badge badge-soft badge-error">
										<XCircle size={12} />
										{m.status_failed()}
									</span>
								{/if}
							</div>

							<div class="grid gap-1 text-sm text-base-content/70">
								<div class="flex items-center gap-2">
									<Clock3 size={14} class="text-base-content/60" />
									<span>
										{m.settings_subtitles_offsetLabel({
											offset:
												syncResult && syncResult.offsetMs !== 0
													? formatOffset(syncResult.offsetMs)
													: formatOffset(subtitle.syncOffset)
										})}
									</span>
								</div>
								{#if syncState === 'error' && syncResult?.error}
									<div class="text-error">{syncResult.error}</div>
								{/if}
								<div>
									{m.settings_subtitles_addedLabel({
										date: formatDisplayDateShort(subtitle.dateAdded)
									})}
								</div>
								{#if subtitle.matchScore !== null && subtitle.matchScore !== undefined}
									<div>{m.settings_subtitles_matchScore({ score: subtitle.matchScore })}</div>
								{/if}
							</div>
						</div>

						<button
							class="btn gap-2 btn-primary btn-sm"
							onclick={() => handleSync(subtitle.id)}
							disabled={syncingSubtitleId === subtitle.id ||
								syncState === 'syncing' ||
								bulkSyncStatus === 'syncing'}
						>
							{#if syncingSubtitleId === subtitle.id || syncState === 'syncing'}
								<Loader2 size={14} class="animate-spin" />
								{m.common_syncing()}
							{:else}
								<RefreshCw size={14} />
								{m.settings_subtitles_reSync()}
							{/if}
						</button>
					</div>
				</div>
			{/each}
		</div>
	{:else}
		<!-- Multiple episodes - group by episode label -->
		<div class="space-y-2">
			{#each [...groupedSubtitles] as [label, groupSubs] (label)}
				{const isExpanded = $derived(expandedGroups.has(label))}
				{const summary = $derived(getGroupSyncSummary(groupSubs))}
				<div class="overflow-hidden rounded-lg border border-base-300 bg-base-100">
					<!-- Group header -->
					<button
						class="flex w-full items-center gap-3 px-4 py-3 text-left transition-colors hover:bg-base-200/50"
						onclick={() => toggleGroup(label)}
					>
						{#if isExpanded}
							<ChevronDown size={16} class="shrink-0 text-base-content/60" />
						{:else}
							<ChevronRight size={16} class="shrink-0 text-base-content/60" />
						{/if}

						<span class="min-w-0 flex-1 truncate text-sm font-medium">{label}</span>

						<div class="flex shrink-0 items-center gap-2">
							<span class="badge badge-ghost badge-sm">
								{m.settings_subtitles_groupSubtitleCount({ count: groupSubs.length })}
							</span>
							{#if summary.synced === summary.total}
								<span class="badge badge-xs badge-success">{m.settings_subtitles_allSynced()}</span>
							{:else if summary.synced > 0}
								<span class="badge badge-xs badge-primary">{summary.synced}/{summary.total}</span>
							{/if}
							{#if summary.inProgress}
								<Loader2 size={14} class="animate-spin text-primary" />
							{/if}
						</div>
					</button>

					<!-- Group content -->
					{#if isExpanded}
						<div class="space-y-2 border-t border-base-300 p-3">
							{#each groupSubs as subtitle (subtitle.id)}
								{const syncState = $derived(getSubtitleSyncState(subtitle.id))}
								{const syncResult = $derived(bulkSyncResults.get(subtitle.id))}
								<div
									class={[
										'rounded-lg border border-base-200 bg-base-200/30 p-3',
										{
											'border-success': syncState === 'success',
											'border-error': syncState === 'error'
										}
									]}
								>
									<div class="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
										<div class="flex flex-wrap items-center gap-2">
											<span class="badge badge-outline badge-sm">
												{subtitle.language.toUpperCase()}
											</span>
											{#if subtitle.format}
												<span class="badge badge-ghost badge-sm">
													{subtitle.format.toUpperCase()}
												</span>
											{/if}
											{#if subtitle.isForced}
												<span class="badge badge-soft badge-sm badge-secondary">
													{m.settings_languages_profiles_variantForced()}
												</span>
											{/if}
											{#if subtitle.isHearingImpaired}
												<span class="badge badge-soft badge-sm badge-info">
													{m.settings_languages_profiles_hi()}
												</span>
											{/if}
											{#if syncState === 'unchanged'}
												<span class="badge badge-ghost badge-soft badge-sm">
													<CheckCircle2 size={10} />
													{m.settings_subtitles_alreadyInSync()}
												</span>
											{:else if syncState === 'success' || (!syncState && subtitle.wasSynced)}
												<span class="badge badge-soft badge-sm badge-accent">
													<CheckCircle2 size={10} />
													{m.livetv_accountTable_syncedStatus()}
												</span>
											{/if}
											{#if syncState === 'error'}
												<span class="badge badge-soft badge-sm badge-error">
													<XCircle size={10} />
													{m.status_failed()}
												</span>
											{/if}

											<span class="text-xs text-base-content/60">
												{syncResult
													? syncResult.offsetMs !== 0
														? formatOffset(syncResult.offsetMs)
														: formatOffset(subtitle.syncOffset)
													: formatOffset(subtitle.syncOffset)}
											</span>
										</div>

										<button
											class="btn gap-1 btn-primary btn-xs"
											onclick={() => handleSync(subtitle.id)}
											disabled={syncingSubtitleId === subtitle.id ||
												syncState === 'syncing' ||
												bulkSyncStatus === 'syncing'}
										>
											{#if syncingSubtitleId === subtitle.id || syncState === 'syncing'}
												<Loader2 size={12} class="animate-spin" />
												{m.common_syncing()}
											{:else}
												<RefreshCw size={12} />
												{m.settings_subtitles_reSync()}
											{/if}
										</button>
									</div>
									{#if syncState === 'error' && syncResult?.error}
										<p class="mt-1 text-xs text-error">{syncResult.error}</p>
									{/if}
								</div>
							{/each}
						</div>
					{/if}
				</div>
			{/each}
		</div>
	{/if}
</ModalWrapper>

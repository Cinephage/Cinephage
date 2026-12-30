<script lang="ts">
	import { ChevronDown, Lock, Unlock, Globe, Shield } from '@lucide/svelte';
	import type { IndexerDefinition } from '#lib/types/indexer.js';
	import * as m from '#lib/paraglide/messages.js';
	import IndexerSettingsFields from './IndexerSettingsFields.svelte';
	import { SectionHeader, ToggleSetting } from '#lib/components/ui/modal/index.js';
	import { isSensitiveDefinitionSetting } from '#lib/shared/sensitiveSettings.js';
	import { SvelteMap, SvelteSet } from 'svelte/reactivity';

	interface Props {
		definition: IndexerDefinition | null;
		name: string;
		url: string;
		urlError: string;
		priority: number;
		/** User override for max requests/minute sent to this indexer. Null = use definition/default. */
		rateLimitPerMinute: number | null;
		/** Most requests and grabs a day. Null = no limit. */
		dailyRequestLimit: number | null;
		dailyGrabLimit: number | null;
		enabled: boolean;
		settings: Record<string, string>;
		hasSensitiveSettings?: Record<string, boolean>;
		enableAutomaticSearch: boolean;
		enableInteractiveSearch: boolean;
		enableReleaseFeed: boolean;
		minimumSeeders: number;
		seedRatio: string;
		seedTime: number | '';
		packSeedTime: number | '';
		rejectDeadTorrents: boolean;
		rejectPasswordProtected: boolean;
		minimumCompletionPercentage: number;
		isTorrent: boolean;
		isUsenet: boolean;
		isStreaming: boolean;
		hasAuthSettings: boolean;
		definitionUrls: string[];
		alternateUrls: string[];
		prowlarrManaged?: boolean;
		jackettManaged?: boolean;
		/** Override URL shown in the read-only managed display (e.g. virtual path for Jackett). */
		managedDisplayUrl?: string;
		onNameChange: (value: string) => void;
		onUrlChange: (value: string) => void;
		onUrlBlur: () => void;
		onPriorityChange: (value: number) => void;
		onRateLimitPerMinuteChange: (value: number | null) => void;
		onDailyRequestLimitChange: (value: number | null) => void;
		onDailyGrabLimitChange: (value: number | null) => void;
		onEnabledChange: (value: boolean) => void;
		onSettingsChange: (settings: Record<string, string>) => void;
		onAutomaticSearchChange: (value: boolean) => void;
		onInteractiveSearchChange: (value: boolean) => void;
		onReleaseFeedChange: (value: boolean) => void;
		onMinimumSeedersChange: (value: number) => void;
		onSeedRatioChange: (value: string) => void;
		onSeedTimeChange: (value: number | '') => void;
		onPackSeedTimeChange: (value: number | '') => void;
		onRejectDeadTorrentsChange: (value: boolean) => void;
		onRejectPasswordProtectedChange: (value: boolean) => void;
		onMinimumCompletionPercentageChange: (value: number) => void;
		additionalCategories?: number[];
		onAdditionalCategoriesChange?: (value: number[]) => void;
	}

	let {
		definition,
		name,
		url,
		urlError,
		priority,
		rateLimitPerMinute,
		dailyRequestLimit,
		dailyGrabLimit,
		enabled,
		settings,
		hasSensitiveSettings = {},
		enableAutomaticSearch,
		enableInteractiveSearch,
		enableReleaseFeed,
		minimumSeeders,
		seedRatio,
		seedTime,
		packSeedTime,
		rejectDeadTorrents,
		rejectPasswordProtected,
		minimumCompletionPercentage,
		isTorrent,
		isUsenet,
		isStreaming,
		hasAuthSettings,
		definitionUrls,
		alternateUrls,
		prowlarrManaged = false,
		jackettManaged = false,
		managedDisplayUrl = undefined,
		onNameChange,
		onUrlChange,
		onUrlBlur,
		onPriorityChange,
		onRateLimitPerMinuteChange,
		onDailyRequestLimitChange,
		onDailyGrabLimitChange,
		onEnabledChange,
		onSettingsChange,
		onAutomaticSearchChange,
		onInteractiveSearchChange,
		onReleaseFeedChange,
		onMinimumSeedersChange,
		onSeedRatioChange,
		onSeedTimeChange,
		onPackSeedTimeChange,
		onRejectDeadTorrentsChange,
		onRejectPasswordProtectedChange,
		onMinimumCompletionPercentageChange,
		additionalCategories = [],
		onAdditionalCategoriesChange
	}: Props = $props();

	const MAX_NAME_LENGTH = 20;
	const nameTooLong = $derived(name.length > MAX_NAME_LENGTH);

	// Collapsible section states
	let authSettingsOpen = $state(true);
	let torrentSettingsOpen = $state(false);
	let usenetSettingsOpen = $state(false);
	let categoriesOpen = $state(false);

	// Show the category restriction panel for newznab/torznab/prowlarr/jackett definitions
	const isNewznabLike = $derived(
		definition?.id === 'newznab' ||
			definition?.id === 'torznab' ||
			definition?.id === 'prowlarr' ||
			definition?.id === 'jackett'
	);

	// Build a parent→children tree from the YAML-defined category map.
	// Parents have IDs where id % 1000 === 0 (2000, 5000, 6000, 8000).
	// Children group under Math.floor(childId / 1000) * 1000.
	type CatNode = { id: number; name: string; children: { id: number; name: string }[] };
	const categoryTree = $derived.by((): CatNode[] => {
		const raw = definition?.capabilities?.categories;
		if (!raw) return [];
		const groups = new SvelteMap<number, CatNode>();
		// First pass: parents
		for (const [idStr, catName] of Object.entries(raw)) {
			const id = parseInt(idStr, 10);
			if (isNaN(id)) continue;
			if (id % 1000 === 0) groups.set(id, { id, name: catName, children: [] });
		}
		// Second pass: children
		for (const [idStr, catName] of Object.entries(raw)) {
			const id = parseInt(idStr, 10);
			if (isNaN(id) || id % 1000 === 0) continue;
			const parentId = Math.floor(id / 1000) * 1000;
			groups.get(parentId)?.children.push({ id, name: catName });
		}
		return [...groups.values()].sort((a, b) => a.id - b.id);
	});

	// All category IDs from the static list (parents + children)
	const allCatIds = $derived(categoryTree.flatMap((g) => [g.id, ...g.children.map((c) => c.id)]));

	// Which IDs are currently selected. Re-initialises whenever the definition changes
	// (allCatIds) or the prop changes (switching between indexers in the modal).
	let selectedIds = $state<Set<number>>(new Set());

	$effect(() => {
		void allCatIds; // re-run when definition changes
		selectedIds =
			additionalCategories && additionalCategories.length > 0
				? new Set(additionalCategories)
				: new Set();
	});

	function emitChange(next: Set<number>) {
		onAdditionalCategoriesChange?.([...next]);
	}

	function toggleParent(group: CatNode) {
		const next = new SvelteSet(selectedIds);
		const allChildChecked =
			group.children.length === 0
				? next.has(group.id)
				: group.children.every((c) => next.has(c.id));
		if (allChildChecked) {
			next.delete(group.id);
			group.children.forEach((c) => next.delete(c.id));
		} else {
			next.add(group.id);
			group.children.forEach((c) => next.add(c.id));
		}
		selectedIds = next;
		emitChange(next);
	}

	function toggleChild(parentId: number, childId: number, siblings: { id: number }[]) {
		const next = new SvelteSet(selectedIds);
		if (next.has(childId)) {
			next.delete(childId);
		} else {
			next.add(childId);
		}
		// Keep parent in sync: check parent if all siblings checked, uncheck if none
		if (siblings.every((s) => next.has(s.id))) {
			next.add(parentId);
		} else {
			next.delete(parentId);
		}
		selectedIds = next;
		emitChange(next);
	}

	function selectAll() {
		const next = new Set(allCatIds);
		selectedIds = next;
		emitChange(next);
	}

	function clearAll() {
		const next = new Set<number>();
		selectedIds = next;
		emitChange(next);
	}

	const restrictionSummary = $derived.by(() => {
		if (allCatIds.length === 0) return '';
		if (selectedIds.size === 0) return m.settings_indexers_openSearch();
		return m.settings_indexers_categoriesSelected({
			count: selectedIds.size,
			total: allCatIds.length
		});
	});

	function shouldTreatSettingConfigured(name: string, type: string): boolean {
		return isSensitiveDefinitionSetting({ name, type })
			? Boolean(hasSensitiveSettings[name])
			: false;
	}

	const authSummary = $derived.by(() => {
		if (!definition?.settings) return m.settings_indexers_noConfigRequired();

		const editableSettings = definition.settings.filter((s) => !s.type.startsWith('info'));

		if (editableSettings.length === 0) return m.settings_indexers_noConfigRequired();

		const configuredCount = editableSettings.filter((s) => {
			const val = settings[s.name];
			return shouldTreatSettingConfigured(s.name, s.type) || (val && val.trim() !== '');
		}).length;

		if (configuredCount === 0) return m.settings_indexers_notConfigured();
		if (configuredCount === editableSettings.length) return m.settings_indexers_fullyConfigured();
		return m.settings_indexers_partiallyConfigured({
			configured: configuredCount,
			total: editableSettings.length
		});
	});

	const authIcon = $derived.by(() => {
		if (!definition?.settings) return Unlock;
		const editableSettings = definition.settings.filter((s) => !s.type.startsWith('info'));
		if (editableSettings.length === 0) return Globe;

		const configuredCount = editableSettings.filter((s) => {
			const val = settings[s.name];
			return shouldTreatSettingConfigured(s.name, s.type) || (val && val.trim() !== '');
		}).length;

		if (configuredCount === editableSettings.length) return Shield;
		if (configuredCount > 0) return Lock;
		return Unlock;
	});

	// Build a concise summary of current torrent settings for the collapsed header
	const torrentSummary = $derived.by(() => {
		const parts: string[] = [];
		parts.push(m.settings_indexers_summarySeeders({ count: minimumSeeders }));
		if (seedRatio) {
			parts.push(m.settings_indexers_summaryRatio({ ratio: seedRatio }));
		}
		if (seedTime !== '' && seedTime > 0) {
			parts.push(m.settings_indexers_summarySeed({ minutes: seedTime }));
		}
		if (packSeedTime !== '' && packSeedTime > 0) {
			parts.push(m.settings_indexers_summaryPack({ minutes: packSeedTime }));
		}
		parts.push(
			rejectDeadTorrents
				? m.settings_indexers_summaryRejectDead()
				: m.settings_indexers_summaryAllowDead()
		);
		return parts.join(' · ');
	});
</script>

{#snippet dailyLimit(
	id: string,
	label: string,
	value: number | null,
	onChange: (value: number | null) => void
)}
	<div class="form-control">
		<label class="label py-1" for={id}>
			<span class="label-text">{label}</span>
			<span class="label-text-alt text-xs">{m.settings_indexers_dailyLimitHint()}</span>
		</label>
		<input
			{id}
			type="number"
			class="input-bordered input input-sm"
			value={value ?? ''}
			oninput={(e) => onChange(parseInt(e.currentTarget.value) || null)}
			min="1"
			max="1000000"
		/>
	</div>
{/snippet}

<div class="space-y-4">
	<!-- Connection Section -->
	<SectionHeader title={m.common_connection()} />

	<div class="grid grid-cols-1 gap-3 sm:grid-cols-3">
		<!-- Name -->
		<div class="form-control">
			<label class="label py-1" for="regular-name">
				<span class="label-text">{m.common_name()}</span>
				{#if !prowlarrManaged && !jackettManaged}
					<span
						class="label-text-alt text-xs {nameTooLong ? 'text-error' : 'text-base-content/60'}"
					>
						{name.length}/{MAX_NAME_LENGTH}
					</span>
				{/if}
			</label>
			{#if prowlarrManaged || jackettManaged}
				<p class="py-1.5 text-sm font-medium">{name}</p>
			{:else}
				<input
					id="regular-name"
					type="text"
					class="input-bordered input input-sm"
					value={name}
					oninput={(e) => onNameChange(e.currentTarget.value)}
					maxlength={MAX_NAME_LENGTH}
					placeholder={definition?.name ?? m.settings_indexers_namePlaceholder()}
				/>
				{#if nameTooLong}
					<p class="label py-0">
						<span class="label-text-alt text-xs text-error">
							{m.settings_indexers_nameTooLong({ count: MAX_NAME_LENGTH })}
						</span>
					</p>
				{/if}
			{/if}
		</div>

		<!-- URL -->
		<div class="form-control">
			<label class="label py-1" for="regular-url">
				<span class="label-text">{m.settings_indexers_url()}</span>
				{#if !prowlarrManaged && !jackettManaged && alternateUrls.length > 0}
					<span class="label-text-alt text-xs text-base-content/60">
						{m.settings_indexers_failoverCountShort({ count: alternateUrls.length })}
					</span>
				{/if}
			</label>
			{#if prowlarrManaged || jackettManaged}
				<p class="py-1.5 font-mono text-xs break-all text-base-content/70">
					{managedDisplayUrl ?? url}
				</p>
			{:else if definitionUrls.length > 1}
				<select
					id="regular-url"
					class="select-bordered select select-sm"
					value={url}
					onchange={(e) => onUrlChange(e.currentTarget.value)}
				>
					{#each definitionUrls as availableUrl (availableUrl)}
						<option value={availableUrl}>
							{availableUrl}
							{#if availableUrl === definition?.siteUrl}{m.settings_indexers_default()}{/if}
						</option>
					{/each}
				</select>
			{:else}
				<input
					id="regular-url"
					type="url"
					class="input-bordered input input-sm {urlError ? 'input-error' : ''}"
					value={url}
					oninput={(e) => onUrlChange(e.currentTarget.value)}
					onblur={onUrlBlur}
					placeholder="https://..."
				/>
				{#if urlError}
					<p class="label py-0">
						<span class="label-text-alt text-error">{urlError}</span>
					</p>
				{/if}
			{/if}
		</div>

		<!-- Priority -->
		<div class="form-control">
			<label class="label py-1" for="regular-priority">
				<span class="label-text">{m.common_priority()}</span>
				<span class="label-text-alt text-xs">{m.settings_indexers_priorityHint()}</span>
			</label>
			<input
				id="regular-priority"
				type="number"
				class="input-bordered input input-sm"
				value={priority}
				oninput={(e) => onPriorityChange(parseInt(e.currentTarget.value) || 25)}
				min="1"
				max="100"
			/>
		</div>

		<!-- Rate limit -->
		<div class="form-control">
			<label class="label py-1" for="regular-rate-limit">
				<span class="label-text">{m.settings_indexers_rateLimit()}</span>
				<span class="label-text-alt text-xs">{m.settings_indexers_rateLimitHint()}</span>
			</label>
			<input
				id="regular-rate-limit"
				type="number"
				class="input-bordered input input-sm"
				value={rateLimitPerMinute ?? ''}
				oninput={(e) => {
					const raw = e.currentTarget.value;
					onRateLimitPerMinuteChange(raw === '' ? null : parseInt(raw) || null);
				}}
				min="1"
				max="600"
				placeholder={m.common_default()}
			/>
		</div>

		<!-- Daily limits -->
		{@render dailyLimit(
			'regular-daily-requests',
			m.settings_indexers_dailyRequestLimit(),
			dailyRequestLimit,
			onDailyRequestLimitChange
		)}
		{@render dailyLimit(
			'regular-daily-grabs',
			m.settings_indexers_dailyGrabLimit(),
			dailyGrabLimit,
			onDailyGrabLimitChange
		)}
	</div>

	<div
		class="mt-3 grid grid-cols-1 gap-3 {definition?.newestReleases
			? 'sm:grid-cols-2'
			: 'sm:grid-cols-3'}"
	>
		<!-- Enabled -->
		<div class="form-control">
			<label class="label py-1" for="regular-enabled">
				<span class="label-text">{m.common_status()}</span>
			</label>
			<label class="flex cursor-pointer items-center gap-2 py-2">
				<input
					id="regular-enabled"
					type="checkbox"
					class="checkbox shrink-0 checkbox-sm checkbox-primary"
					checked={enabled}
					onchange={(e) => onEnabledChange(e.currentTarget.checked)}
				/>
				<span class="text-sm">{enabled ? m.common_enabled() : m.common_disabled()}</span>
			</label>
		</div>

		<!-- Search Settings -->
		<ToggleSetting
			checked={enableAutomaticSearch}
			label={m.indexer_label_automaticSearch()}
			description={m.indexer_desc_automaticSearch()}
			onchange={() => onAutomaticSearchChange(!enableAutomaticSearch)}
		/>
		<ToggleSetting
			checked={enableInteractiveSearch}
			label={m.indexer_label_interactiveSearch()}
			description={m.indexer_desc_interactiveSearch()}
			onchange={() => onInteractiveSearchChange(!enableInteractiveSearch)}
		/>
		{#if definition?.newestReleases}
			<ToggleSetting
				checked={enableReleaseFeed}
				label={m.indexer_label_releaseFeed()}
				description={m.indexer_desc_releaseFeed()}
				disabled={!enableAutomaticSearch}
				onchange={() => onReleaseFeedChange(!enableReleaseFeed)}
			/>
		{/if}
	</div>

	<!-- Authentication Section (collapsible, only when has settings) -->
	{#if prowlarrManaged || jackettManaged}
		<div
			class="flex items-center gap-3 rounded-box border border-base-300 bg-base-200/60 px-4 py-3 text-sm text-base-content/70"
		>
			<Lock class="h-4 w-4 shrink-0" />
			<span>
				{m.settings_indexers_managedAuth({ manager: prowlarrManaged ? 'Prowlarr' : 'Jackett' })}
			</span>
		</div>
	{:else if hasAuthSettings && definition}
		{const AuthIcon = $derived(authIcon)}
		<div class={['collapse rounded-lg bg-base-200', { 'collapse-open': authSettingsOpen }]}>
			<button
				type="button"
				class="collapse-title flex min-h-0 items-center justify-between px-4 py-3 text-sm font-medium"
				onclick={() => (authSettingsOpen = !authSettingsOpen)}
			>
				<div class="flex min-w-0 items-center gap-2">
					<AuthIcon class="h-4 w-4 shrink-0 text-base-content/70" />
					<span>
						{isStreaming
							? m.livetv_portalScanModal_stepConfig()
							: m.settings_indexers_authentication()}
					</span>
					{#if !authSettingsOpen}
						<span class="ml-2 text-xs font-normal text-base-content/60">
							{authSummary}
						</span>
					{/if}
				</div>
				<ChevronDown
					class="ml-2 h-4 w-4 shrink-0 transition-transform {authSettingsOpen ? 'rotate-180' : ''}"
				/>
			</button>
			<div class="collapse-content px-4 pb-4">
				<div class="grid grid-cols-1 gap-3 md:grid-cols-2">
					<IndexerSettingsFields
						settingsDefinitions={definition.settings}
						{settings}
						{hasSensitiveSettings}
						onchange={(newSettings) => onSettingsChange(newSettings)}
					/>
				</div>
			</div>
		</div>
	{/if}

	<!-- Torrent Settings (collapsible, torrent protocol only) -->
	{#if isTorrent}
		<div class={['collapse rounded-lg bg-base-200', { 'collapse-open': torrentSettingsOpen }]}>
			<button
				type="button"
				class="collapse-title flex min-h-0 items-center justify-between px-4 py-3 text-sm font-medium"
				onclick={() => (torrentSettingsOpen = !torrentSettingsOpen)}
			>
				<div class="min-w-0">
					<span>{m.settings_indexers_torrentSettings()}</span>
					{#if !torrentSettingsOpen}
						<span class="ml-3 text-xs font-normal text-base-content/60">
							{torrentSummary}
						</span>
					{/if}
				</div>
				<ChevronDown
					class="ml-2 h-4 w-4 shrink-0 transition-transform {torrentSettingsOpen
						? 'rotate-180'
						: ''}"
				/>
			</button>
			<div class="collapse-content px-4 pb-4">
				<div class="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
					<div class="form-control">
						<label class="label py-1" for="minimumSeeders">
							<span class="label-text">{m.settings_indexers_minSeeders()}</span>
							<span class="label-text-alt text-xs">0+</span>
						</label>
						<input
							id="minimumSeeders"
							type="number"
							class="input-bordered input input-sm"
							value={minimumSeeders}
							oninput={(e) => onMinimumSeedersChange(parseInt(e.currentTarget.value) || 0)}
							min="0"
						/>
						<p class="label py-0">
							<span class="label-text-alt text-xs">{m.settings_indexers_skipReleasesBelow()}</span>
						</p>
					</div>

					<div class="form-control">
						<label class="label py-1" for="seedRatio">
							<span class="label-text">{m.settings_indexers_seedRatio()}</span>
						</label>
						<input
							id="seedRatio"
							type="text"
							class="input-bordered input input-sm"
							value={seedRatio}
							oninput={(e) => onSeedRatioChange(e.currentTarget.value)}
							placeholder="e.g., 1.0"
						/>
						<p class="label py-0">
							<span class="label-text-alt text-xs">
								{m.settings_indexers_seedRatioFallbackHint()}
							</span>
						</p>
					</div>

					<div class="form-control">
						<label class="label py-1" for="seedTime">
							<span class="label-text">{m.settings_indexers_seedTime()}</span>
							<span class="label-text-alt text-xs">{m.settings_indexers_seedTimeUnit()}</span>
						</label>
						<input
							id="seedTime"
							type="number"
							class="input-bordered input input-sm"
							value={seedTime}
							oninput={(e) => {
								const val = e.currentTarget.value;
								onSeedTimeChange(val === '' ? '' : parseInt(val) || 0);
							}}
							min="0"
							placeholder={m.settings_indexers_minutesPlaceholder()}
						/>
					</div>

					<div class="form-control">
						<label class="label py-1" for="packSeedTime">
							<span class="label-text">{m.settings_indexers_packSeedTime()}</span>
							<span class="label-text-alt text-xs">{m.settings_indexers_seedTimeUnit()}</span>
						</label>
						<input
							id="packSeedTime"
							type="number"
							class="input-bordered input input-sm"
							value={packSeedTime}
							oninput={(e) => {
								const val = e.currentTarget.value;
								onPackSeedTimeChange(val === '' ? '' : parseInt(val) || 0);
							}}
							min="0"
							placeholder={m.settings_indexers_minutesPlaceholder()}
						/>
					</div>
				</div>

				<div class="mt-3">
					<ToggleSetting
						checked={rejectDeadTorrents}
						label={m.indexer_label_rejectDeadTorrents()}
						description={m.indexer_desc_rejectDeadTorrents()}
						onchange={() => onRejectDeadTorrentsChange(!rejectDeadTorrents)}
					/>
				</div>
			</div>
		</div>
	{/if}

	<!-- Usenet Settings (collapsible, usenet protocol only) -->
	{#if isUsenet}
		<div class={['collapse rounded-lg bg-base-200', { 'collapse-open': usenetSettingsOpen }]}>
			<button
				type="button"
				class="collapse-title flex min-h-0 items-center justify-between px-4 py-3 text-sm font-medium"
				onclick={() => (usenetSettingsOpen = !usenetSettingsOpen)}
			>
				<div class="min-w-0">
					<span>{m.settings_indexers_usenetSettings()}</span>
					{#if !usenetSettingsOpen}
						<span class="ml-3 text-xs font-normal text-base-content/60">
							{m.settings_indexers_minCompletionSummary({ percent: minimumCompletionPercentage })}
						</span>
					{/if}
				</div>
				<ChevronDown
					class="ml-2 h-4 w-4 shrink-0 transition-transform {usenetSettingsOpen
						? 'rotate-180'
						: ''}"
				/>
			</button>
			<div class="collapse-content px-4 pb-4">
				<div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
					<div class="form-control">
						<label class="label py-1" for="minimumCompletionPercentage">
							<span class="label-text">{m.settings_indexers_minCompletion()}</span>
							<span class="label-text-alt text-xs">0-100</span>
						</label>
						<input
							id="minimumCompletionPercentage"
							type="number"
							class="input-bordered input input-sm"
							value={minimumCompletionPercentage}
							oninput={(e) =>
								onMinimumCompletionPercentageChange(parseInt(e.currentTarget.value) || 95)}
							min="0"
							max="100"
						/>
						<p class="label py-0">
							<span class="label-text-alt text-xs">{m.settings_indexers_minCompletionHint()}</span>
						</p>
					</div>
				</div>

				<div class="mt-3">
					<ToggleSetting
						checked={rejectPasswordProtected}
						label={m.settings_indexers_rejectPassword()}
						description={m.settings_indexers_rejectPasswordDesc()}
						onchange={() => onRejectPasswordProtectedChange(!rejectPasswordProtected)}
					/>
				</div>
			</div>
		</div>
	{/if}

	<!-- Streaming Info (streaming protocol only) -->
	{#if isStreaming}
		<div class="rounded-lg bg-info/10 p-4">
			<p class="text-sm text-base-content/70">
				{m.settings_indexers_streamingIndexerInfo()}
			</p>
			<ul class="mt-2 list-inside list-disc text-sm text-base-content/60">
				<li>{m.settings_indexers_streamingScoredLower()}</li>
				<li>{m.settings_indexers_streamingUpgradable()}</li>
				<li>{m.settings_indexers_streamingImmediate()}</li>
			</ul>
		</div>
	{/if}

	<!-- Category Restriction (Newznab/Torznab only) -->
	{#if isNewznabLike && categoryTree.length > 0}
		<div class={['collapse rounded-lg bg-base-200', { 'collapse-open': categoriesOpen }]}>
			<button
				type="button"
				class="collapse-title flex min-h-0 items-center justify-between px-4 py-3 text-sm font-medium"
				onclick={() => (categoriesOpen = !categoriesOpen)}
			>
				<div class="min-w-0">
					<span>{m.settings_indexers_categoryRestriction()}</span>
					{#if !categoriesOpen}
						<span class="ml-3 text-xs font-normal text-base-content/60">
							{restrictionSummary}
						</span>
					{/if}
				</div>
				<ChevronDown
					class="ml-2 h-4 w-4 shrink-0 transition-transform {categoriesOpen ? 'rotate-180' : ''}"
				/>
			</button>
			<div class="collapse-content px-4 pb-4">
				<p class="mb-2 text-xs text-base-content/60">
					{m.settings_indexers_categoryRestrictionDesc()}
				</p>
				<div class="mb-3 flex gap-2">
					<button type="button" class="btn btn-ghost btn-xs" onclick={selectAll}>
						{m.action_selectAll()}
					</button>
					<button type="button" class="btn btn-ghost btn-xs" onclick={clearAll}>
						{m.action_clear()}
					</button>
				</div>
				<div class="space-y-3">
					{#each categoryTree as group (group.id)}
						{const childrenChecked = $derived(
							group.children.filter((c) => selectedIds.has(c.id)).length
						)}
						{const allChildrenChecked = $derived(
							group.children.length === 0
								? selectedIds.has(group.id)
								: childrenChecked === group.children.length
						)}
						{const someChildrenChecked = $derived(childrenChecked > 0 && !allChildrenChecked)}
						<div>
							<!-- Parent row -->
							<label
								class="flex cursor-pointer items-center gap-2 rounded px-1 py-1 hover:bg-base-300"
							>
								<input
									type="checkbox"
									class="checkbox shrink-0 checkbox-sm checkbox-primary"
									checked={allChildrenChecked}
									indeterminate={someChildrenChecked}
									onchange={() => toggleParent(group)}
								/>
								<span class="text-sm font-medium">{group.name}</span>
								<span class="text-xs text-base-content/60">({group.id})</span>
							</label>
							<!-- Children grid -->
							{#if group.children.length > 0}
								<div class="mt-1 ml-6 grid grid-cols-2 gap-x-4 gap-y-0.5 sm:grid-cols-3">
									{#each group.children as child (child.id)}
										<label
											class="flex cursor-pointer items-center gap-2 rounded px-1 py-0.5 hover:bg-base-300"
										>
											<input
												type="checkbox"
												class="checkbox shrink-0 checkbox-xs checkbox-primary"
												checked={selectedIds.has(child.id)}
												onchange={() => toggleChild(group.id, child.id, group.children)}
											/>
											<span class="truncate text-sm text-base-content/80">
												{child.name.includes('/')
													? child.name.split('/').slice(1).join('/')
													: child.name}
												<span class="text-xs text-base-content/60">({child.id})</span>
											</span>
										</label>
									{/each}
								</div>
							{/if}
						</div>
					{/each}
				</div>
			</div>
		</div>
	{/if}
</div>

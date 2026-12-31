<script lang="ts">
	import * as m from '#lib/paraglide/messages.js';
	import type { SmartListMediaType } from '#lib/server/smartlists/types.js';
	import { Settings } from '@lucide/svelte';

	interface Props {
		sortBy: string;
		itemLimit: number;
		excludeInLibrary: boolean;
		refreshIntervalHours: number;
		enabled?: boolean;
		mediaType: SmartListMediaType;
		listSourceType?:
			| 'tmdb-discover'
			| 'external-json'
			| 'playlist'
			| 'musicbrainz-new-releases'
			| 'user-listening';
		open?: boolean;
		onToggle?: (open: boolean) => void;
	}

	let {
		sortBy = $bindable(),
		itemLimit = $bindable(),
		excludeInLibrary = $bindable(),
		refreshIntervalHours = $bindable(),
		enabled = $bindable(true),
		mediaType,
		listSourceType = 'tmdb-discover',
		open = $bindable(false),
		onToggle
	}: Props = $props();

	const sortOptions = [
		{ value: 'popularity.desc', label: m.smartlists_settings_sortMostPopular() },
		{ value: 'popularity.asc', label: m.smartlists_settings_sortLeastPopular() },
		{ value: 'vote_average.desc', label: m.smartlists_settings_sortHighestRated() },
		{ value: 'vote_average.asc', label: m.smartlists_settings_sortLowestRated() },
		{ value: 'primary_release_date.desc', label: m.smartlists_settings_sortNewest() },
		{ value: 'primary_release_date.asc', label: m.smartlists_settings_sortOldest() },
		{ value: 'title.asc', label: m.smartlists_settings_sortTitleAZ() },
		{ value: 'title.desc', label: m.smartlists_settings_sortTitleZA() }
	];

	const intervalOptions = [
		{ value: 1, label: m.smartlists_settings_everyHour() },
		{ value: 6, label: m.smartlists_settings_every6Hours() },
		{ value: 12, label: m.smartlists_settings_every12Hours() },
		{ value: 24, label: m.smartlists_settings_daily() },
		{ value: 48, label: m.smartlists_settings_every2Days() },
		{ value: 168, label: m.smartlists_settings_weekly() }
	];
</script>

<div class="collapse-arrow collapse rounded-lg border border-base-300 bg-base-100">
	<input
		type="checkbox"
		bind:checked={open}
		onchange={(e) => onToggle?.(e.currentTarget.checked)}
	/>
	<div class="collapse-title font-medium">
		<div class="flex items-center gap-2">
			<Settings class="h-4 w-4 text-base-content/70" />
			{m.smartlists_settings_title()}
		</div>
	</div>
	<div class="collapse-content">
		<div class="space-y-4 pt-2">
			<!-- Sort & Limit (TMDB discover sorts; a music list has a source order) -->
			{#if listSourceType === 'tmdb-discover' || mediaType === 'music'}
				<div class="grid grid-cols-1 gap-4 sm:grid-cols-2">
					{#if listSourceType === 'tmdb-discover'}
						<div class="form-control">
							<label class="label py-1" for="sortBy">
								<span class="label-text text-xs font-medium text-base-content/60">
									{m.smartlists_settings_sortBy()}
								</span>
							</label>
							<select
								id="sortBy"
								bind:value={sortBy}
								class="select-bordered select w-full select-sm"
							>
								{#each sortOptions as opt (opt.value)}
									<option value={opt.value}>{opt.label}</option>
								{/each}
							</select>
						</div>
					{/if}
					<div class="form-control">
						<label class="label py-1" for="itemLimit">
							<span class="label-text text-xs font-medium text-base-content/60">
								{m.smartlists_settings_maxItems()}
							</span>
						</label>
						<input
							type="number"
							id="itemLimit"
							bind:value={itemLimit}
							min="1"
							max={mediaType === 'music' ? 200 : 1000}
							class="input-bordered input w-full input-sm"
						/>
					</div>
				</div>
			{/if}

			<!-- Refresh Interval -->
			<div class="form-control">
				<label class="label py-1" for="refreshInterval">
					<span class="label-text text-xs font-medium text-base-content/60">
						{m.smartlists_settings_refreshInterval()}
					</span>
				</label>
				<select
					id="refreshInterval"
					bind:value={refreshIntervalHours}
					class="select-bordered select w-full select-sm"
				>
					{#each intervalOptions as opt (opt.value)}
						<option value={opt.value}>{opt.label}</option>
					{/each}
				</select>
			</div>

			<label class="flex cursor-pointer items-start gap-3 rounded-lg border border-base-300 p-3">
				<input
					id="autoRefresh"
					type="checkbox"
					bind:checked={enabled}
					class="checkbox mt-0.5 checkbox-sm checkbox-primary"
				/>
				<span class="label-text flex flex-col gap-0.5">
					<span>{m.smartlists_settings_autoRefresh()}</span>
					<span class="text-xs text-base-content/60">
						{m.smartlists_settings_autoRefreshHint()}
					</span>
				</span>
			</label>

			<!-- Exclude in Library (a TMDB discover filter; music items are marked instead) -->
			{#if mediaType !== 'music'}
				<label class="flex cursor-pointer items-center gap-3 rounded-lg border border-base-300 p-3">
					<input
						type="checkbox"
						bind:checked={excludeInLibrary}
						class="checkbox checkbox-sm checkbox-primary"
					/>
					<span class="label-text">{m.smartlists_settings_excludeInLibrary()}</span>
				</label>
			{/if}

		</div>
	</div>
</div>

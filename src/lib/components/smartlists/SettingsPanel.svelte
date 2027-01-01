<script lang="ts">
	import * as m from '#lib/paraglide/messages.js';
	import type { SmartListMediaType } from '#lib/server/smartlists/types.js';
	import { Minus, Plus } from '@lucide/svelte';

	interface Props {
		itemLimit: number;
		excludeInLibrary: boolean;
		refreshIntervalHours: number;
		enabled?: boolean;
		mediaType: SmartListMediaType;
	}

	let {
		itemLimit = $bindable(),
		excludeInLibrary = $bindable(),
		refreshIntervalHours = $bindable(),
		enabled = $bindable(true),
		mediaType
	}: Props = $props();

	const intervalOptions = $derived([
		{ value: 1, label: m.smartlists_settings_everyHour() },
		{ value: 6, label: m.smartlists_settings_every6Hours() },
		{ value: 12, label: m.smartlists_settings_every12Hours() },
		{ value: 24, label: m.smartlists_settings_daily() },
		{ value: 48, label: m.smartlists_settings_every2Days() },
		{ value: 168, label: m.smartlists_settings_weekly() }
	]);

	const maxLimit = $derived(mediaType === 'music' ? 200 : 1000);

	function stepLimit(delta: number) {
		const current = Number(itemLimit) || 1;
		itemLimit = Math.max(1, Math.min(maxLimit, current + delta));
	}
</script>

<section class="rounded-2xl border border-base-content/10 bg-base-100 p-4">
	<div class="flex flex-wrap items-baseline gap-2">
		<h2 class="text-sm font-semibold">{m.smartlists_editor_scheduleTitle()}</h2>
	</div>

	<div
		class="mt-3 divide-y divide-base-content/10 rounded-xl border border-base-content/10 bg-base-200/20"
	>
		<div class="flex flex-wrap items-center gap-3 px-3 py-3">
			<div class="min-w-0 flex-1">
				<label class="block text-sm font-semibold" for="refreshInterval">
					{m.smartlists_settings_refreshInterval()}
				</label>
				<span class="mt-0.5 block text-xs text-base-content/60">
					{enabled === false ? m.smartlists_editor_autoOff() : m.smartlists_editor_scheduleHint()}
				</span>
			</div>
			<select
				id="refreshInterval"
				bind:value={refreshIntervalHours}
				class="select w-full select-sm sm:w-44"
			>
				{#each intervalOptions as opt (opt.value)}
					<option value={opt.value}>{opt.label}</option>
				{/each}
			</select>
		</div>

		<div class="flex items-center gap-3 px-3 py-3">
			<div class="min-w-0 flex-1">
				<label class="block text-sm font-semibold" for="autoRefresh">
					{m.smartlists_settings_autoRefresh()}
				</label>
				<span class="mt-0.5 block text-xs text-base-content/60">
					{m.smartlists_settings_autoRefreshHint()}
				</span>
			</div>
			<input
				id="autoRefresh"
				type="checkbox"
				bind:checked={enabled}
				class="toggle toggle-primary toggle-sm"
			/>
		</div>

		<div class="flex flex-wrap items-center gap-3 px-3 py-3">
			<div class="min-w-0 flex-1">
				<label class="block text-sm font-semibold" for="itemLimit">
					{m.smartlists_settings_maxItems()}
				</label>
				<span class="mt-0.5 block text-xs text-base-content/60">
					{m.smartlists_editor_maxItemsSub()}
				</span>
			</div>
			<div
				class="flex items-center overflow-hidden rounded-lg border border-base-content/15 bg-base-100"
			>
				<button
					type="button"
					class="grid h-8 w-8 cursor-pointer place-items-center text-base-content/70 hover:bg-base-200"
					aria-label={m.smartlists_editor_decrease()}
					onclick={() => stepLimit(-1)}
				>
					<Minus class="h-3.5 w-3.5" />
				</button>
				<input
					id="itemLimit"
					type="number"
					bind:value={itemLimit}
					min="1"
					max={maxLimit}
					class="h-8 w-16 [appearance:textfield] border-x border-base-content/15 bg-transparent text-center text-sm tabular-nums focus:outline-none [&::-webkit-inner-spin-button]:appearance-none"
				/>
				<button
					type="button"
					class="grid h-8 w-8 cursor-pointer place-items-center text-base-content/70 hover:bg-base-200"
					aria-label={m.smartlists_editor_increase()}
					onclick={() => stepLimit(1)}
				>
					<Plus class="h-3.5 w-3.5" />
				</button>
			</div>
		</div>

		{#if mediaType !== 'music'}
			<div class="flex items-center gap-3 px-3 py-3">
				<div class="min-w-0 flex-1">
					<label class="block text-sm font-semibold" for="excludeInLibrary">
						{m.smartlists_settings_excludeInLibrary()}
					</label>
				</div>
				<input
					id="excludeInLibrary"
					type="checkbox"
					bind:checked={excludeInLibrary}
					class="toggle toggle-primary toggle-sm"
				/>
			</div>
		{/if}
	</div>
</section>

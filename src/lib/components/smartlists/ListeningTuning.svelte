<script lang="ts">
	import { SlidersHorizontal } from '@lucide/svelte';
	import * as m from '#lib/paraglide/messages.js';

	interface Props {
		recentShare?: number;
		songLimit?: number;
		albumLimit?: number;
	}

	let {
		recentShare = $bindable(50),
		songLimit = $bindable(12),
		albumLimit = $bindable(8)
	}: Props = $props();
</script>

<div class="space-y-4 rounded-lg border border-base-300 bg-base-100 p-4">
	<div class="flex items-center gap-2 text-sm font-medium">
		<SlidersHorizontal class="h-4 w-4 text-primary" />
		{m.smartlists_music_listeningTuningTitle()}
	</div>

	<div class="form-control">
		<label class="label py-1" for="listeningRecentShare">
			<span class="label-text text-xs font-medium text-base-content/60">
				{m.smartlists_music_recentWeight()}
			</span>
			<span class="label-text-alt text-xs">
				{m.smartlists_music_recentValue({ value: recentShare })}
			</span>
		</label>
		<input
			id="listeningRecentShare"
			type="range"
			class="range range-primary range-sm"
			min="0"
			max="100"
			step="10"
			bind:value={recentShare}
		/>
		<div class="flex justify-between px-1 text-[10px] text-base-content/60">
			<span>{m.smartlists_music_allTime()}</span>
			<span>{m.smartlists_music_recent()}</span>
		</div>
		<p class="mt-1 text-xs text-base-content/60">{m.smartlists_music_recentWeightHint()}</p>
	</div>

	<div class="grid grid-cols-2 gap-3">
		<div class="form-control">
			<label class="label py-1" for="listeningSongLimit">
				<span class="label-text text-xs font-medium text-base-content/60">
					{m.smartlists_music_songLimit()}
				</span>
			</label>
			<input
				id="listeningSongLimit"
				type="number"
				bind:value={songLimit}
				min="0"
				max="200"
				class="input-bordered input w-full input-sm"
			/>
		</div>
		<div class="form-control">
			<label class="label py-1" for="listeningAlbumLimit">
				<span class="label-text text-xs font-medium text-base-content/60">
					{m.smartlists_music_albumLimit()}
				</span>
			</label>
			<input
				id="listeningAlbumLimit"
				type="number"
				bind:value={albumLimit}
				min="0"
				max="200"
				class="input-bordered input w-full input-sm"
			/>
		</div>
	</div>
	<p class="text-xs text-base-content/60">{m.smartlists_music_laneHint()}</p>
</div>

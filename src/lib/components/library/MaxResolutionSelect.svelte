<script lang="ts">
	import * as m from '#lib/paraglide/messages.js';
	import {
		DESIRED_QUALITIES,
		DESIRED_QUALITY_LABELS,
		type DesiredQuality
	} from '#lib/types/library.js';

	interface Props {
		id: string;
		value: DesiredQuality | null;
	}

	let { id, value = $bindable() }: Props = $props();
</script>

<div class="form-control w-full">
	<label class="label py-0.5" for={id}>
		<span class="label-text text-xs text-base-content/80">{m.library_maxResolution()}</span>
	</label>
	<select
		{id}
		class="select-bordered select w-full select-sm"
		value={value ?? ''}
		onchange={(e) => (value = (e.currentTarget.value || null) as DesiredQuality | null)}
	>
		<option value="">{m.library_maxResolutionNone()}</option>
		{#each DESIRED_QUALITIES as resolution (resolution)}
			<option value={resolution}>{DESIRED_QUALITY_LABELS[resolution]}</option>
		{/each}
	</select>
	{#if value}
		<p class="mt-1 text-xs text-base-content/60">{m.library_maxResolutionHint()}</p>
	{/if}
</div>

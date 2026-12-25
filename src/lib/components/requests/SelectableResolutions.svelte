<script lang="ts">
	import {
		DESIRED_QUALITIES,
		DESIRED_QUALITY_LABELS,
		isAboveResolution,
		type DesiredQuality
	} from '#lib/types/library.js';

	interface Props {
		selected: DesiredQuality[];
		/** Resolutions above it cannot be offered. */
		ceiling: DesiredQuality | null;
		disabled?: boolean;
		onchange: (selected: DesiredQuality[]) => void;
	}

	let { selected, ceiling, disabled = false, onchange }: Props = $props();

	const choices = $derived(
		DESIRED_QUALITIES.map((resolution) => ({
			resolution,
			above: isAboveResolution(resolution, ceiling)
		}))
	);

	function toggle(resolution: DesiredQuality) {
		onchange(
			selected.includes(resolution)
				? selected.filter((pick) => pick !== resolution)
				: [...selected, resolution]
		);
	}
</script>

<div class="flex flex-wrap gap-x-6 gap-y-2">
	{#each choices as { resolution, above } (resolution)}
		<label
			class="flex items-center gap-2.5 text-sm {above ? 'text-base-content/40' : 'cursor-pointer'}"
		>
			<input
				type="checkbox"
				class="checkbox checkbox-sm checkbox-primary"
				disabled={disabled || above}
				checked={!above && selected.includes(resolution)}
				onchange={() => toggle(resolution)}
			/>
			{DESIRED_QUALITY_LABELS[resolution]}
		</label>
	{/each}
</div>

<script lang="ts">
	import SelectControl from './controls/SelectControl.svelte';
	import LogoMultiControl from './controls/LogoMultiControl.svelte';
	import RangeControl from './controls/RangeControl.svelte';
	import SliderControl from './controls/SliderControl.svelte';
	import KeywordsControl from './controls/KeywordsControl.svelte';
	import { withFacetOp } from '#lib/filters/selection.js';
	import type { FacetValue, FacetView } from '#lib/filters/types.js';
	import type { MatchOp } from '#lib/filters/ops.js';

	let { facet, onchange }: { facet: FacetView; onchange: (value: FacetValue | null) => void } =
		$props();

	/**
	 * The operator exists once there is more than one id to combine, and only
	 * for a facet whose declaration offers a choice of readings.
	 */
	const listValue = $derived(facet.value?.kind === 'ids' ? facet.value : null);
	const currentOp = $derived<MatchOp | null>(
		listValue && facet.ops && listValue.ids.length > 1 ? (listValue.op ?? facet.ops.default) : null
	);

	function setOp(op: MatchOp) {
		const next = listValue ? withFacetOp(listValue, op) : null;
		if (next) onchange(next);
	}
</script>

<div class="space-y-1">
	{#if facet.hint}
		<span class="px-1 text-xs font-medium text-base-content/50">{facet.hint}</span>
	{/if}
	{#if facet.control === 'keywords'}
		<KeywordsControl {facet} {onchange} />
	{:else if facet.control === 'range'}
		<RangeControl {facet} {onchange} />
	{:else if facet.control === 'slider'}
		<SliderControl {facet} {onchange} />
	{:else if facet.control === 'logo-multi'}
		<LogoMultiControl
			{facet}
			{onchange}
			ops={currentOp ? facet.ops : undefined}
			op={currentOp}
			onop={setOp}
		/>
	{:else}
		<SelectControl
			{facet}
			{onchange}
			ops={currentOp ? facet.ops : undefined}
			op={currentOp}
			onop={setOp}
		/>
	{/if}
</div>

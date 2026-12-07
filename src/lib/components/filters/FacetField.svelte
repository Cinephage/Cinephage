<script lang="ts">
	import * as m from '#lib/paraglide/messages.js';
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

	/** The operator only exists once there is more than one id to combine. */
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
	<!--
		How the selected ids combine belongs to the facet, not to one control, so
		it renders here for every list facet that offers a choice.
	-->
	{#if currentOp && facet.ops}
		<div class="flex justify-end px-1 pb-1">
			<div class="join" role="group" aria-label={facet.label}>
				{#each facet.ops.choices as op (op)}
					<button
						type="button"
						class="btn join-item btn-xs {currentOp === op
							? 'btn-primary'
							: 'border-base-300 btn-outline'}"
						aria-pressed={currentOp === op}
						onclick={() => setOp(op)}
					>
						{op === 'any' ? m.discover_filter_matchAny() : m.discover_filter_matchAll()}
					</button>
				{/each}
			</div>
		</div>
	{/if}
	{#if facet.control === 'keywords'}
		<KeywordsControl {facet} {onchange} />
	{:else if facet.control === 'range'}
		<RangeControl {facet} {onchange} />
	{:else if facet.control === 'slider'}
		<SliderControl {facet} {onchange} />
	{:else if facet.control === 'logo-multi'}
		<LogoMultiControl {facet} {onchange} />
	{:else}
		<SelectControl {facet} {onchange} />
	{/if}
</div>

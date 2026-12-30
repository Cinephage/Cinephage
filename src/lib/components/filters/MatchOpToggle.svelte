<script lang="ts">
	import * as m from '#lib/paraglide/messages.js';
	import type { MatchOp } from '#lib/filters/ops.js';
	import type { FacetOps } from '#lib/filters/types.js';

	/**
	 * "Match any / Match all" for one list facet. It lives in the facet's own
	 * label row: the reading belongs to the filter, and the group heading above
	 * it (Content, Availability) must not look like the thing being switched.
	 */
	let {
		ops,
		value,
		label,
		onpick
	}: {
		ops: FacetOps;
		value: MatchOp;
		label: string;
		onpick: (op: MatchOp) => void;
	} = $props();
</script>

<span class="join normal-case" role="group" aria-label={label}>
	{#each ops.choices as op (op)}
		<button
			type="button"
			class="btn join-item btn-xs {value === op ? 'btn-selected' : 'border-base-300 btn-outline'}"
			aria-pressed={value === op}
			onclick={() => onpick(op)}
		>
			{op === 'any' ? m.discover_filter_matchAny() : m.discover_filter_matchAll()}
		</button>
	{/each}
</span>

<script lang="ts">
	import LogoListSelect from '../LogoListSelect.svelte';
	import MatchOpToggle from '../MatchOpToggle.svelte';
	import type { FacetValue, FacetView, FacetOps } from '#lib/filters/types.js';
	import type { MatchOp } from '#lib/filters/ops.js';
	import { SvelteSet } from 'svelte/reactivity';

	let {
		facet,
		onchange,
		ops,
		op,
		onop
	}: {
		facet: FacetView;
		onchange: (value: FacetValue | null) => void;
		/** Present only while the facet has more than one id and offers a choice. */
		ops?: FacetOps;
		op?: MatchOp | null;
		onop?: (op: MatchOp) => void;
	} = $props();

	const items = $derived(
		facet.options.map((option) => ({
			id: Number(option.id),
			name: option.label,
			logoPath: option.logoPath ?? null
		}))
	);

	const selected = $derived(facet.value?.kind === 'ids' ? facet.value.ids.map(Number) : []);

	function toggle(id: number) {
		const next = new SvelteSet(selected);
		if (next.has(id)) next.delete(id);
		else next.add(id);
		onchange(
			next.size > 0
				? {
						kind: 'ids',
						ids: [...next].map(String),
						op: facet.value?.kind === 'ids' ? facet.value.op : undefined
					}
				: null
		);
	}
</script>

<div class="form-control">
	<span
		class="label flex items-center justify-between gap-2 text-sm font-bold tracking-wide text-base-content/70 uppercase"
	>
		<span class="flex items-center gap-2">
			<span>{facet.label}</span>
			{#if selected.length > 0}
				<span class="badge badge-sm badge-primary">{selected.length}</span>
			{/if}
		</span>
		{#if ops && op && onop}
			<MatchOpToggle {ops} value={op} label={facet.label} onpick={onop} />
		{/if}
	</span>
	<LogoListSelect {items} {selected} onToggle={toggle} searchable={facet.searchable ?? false} />
</div>

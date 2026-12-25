<script lang="ts">
	import MultiSelectDropdown from '../MultiSelectDropdown.svelte';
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

	const selected = $derived.by(() => {
		const value = facet.value;
		if (value?.kind === 'ids') return value.ids;
		if (value?.kind === 'scalar') return [value.value];
		return [];
	});

	const options = $derived(
		facet.options.map((option) => ({
			id: option.id,
			label: option.label,
			title: option.title
		}))
	);

	/** Multi-select stacks; single-select (and a preset) toggles off when re-picked. */
	function toggle(id: string) {
		if (facet.control === 'multi') {
			const next = new SvelteSet(selected);
			if (next.has(id)) next.delete(id);
			else next.add(id);
			onchange(
				next.size > 0
					? {
							kind: 'ids',
							ids: [...next],
							op: facet.value?.kind === 'ids' ? facet.value.op : undefined
						}
					: null
			);
			return;
		}
		onchange(selected[0] === id ? null : { kind: 'scalar', value: id });
	}
</script>

<MultiSelectDropdown
	id={facet.id}
	label={facet.label}
	{options}
	{selected}
	mode={facet.control === 'multi' ? 'multiple' : 'single'}
	searchable={facet.searchable ?? false}
	placeholder={facet.placeholder ?? ''}
	onToggle={toggle}
	onClear={() => onchange(null)}
>
	{#snippet trailing()}
		{#if ops && op && onop}
			<MatchOpToggle {ops} value={op} label={facet.label} onpick={onop} />
		{/if}
	{/snippet}
</MultiSelectDropdown>

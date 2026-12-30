<script lang="ts">
	/** A count that filters the list below it when clicked. */
	interface Props {
		label: string;
		/** `null` while the count is not known yet. */
		count: number | null;
		/** Text class of a count above zero; at zero there is nothing to point at. */
		tone?: string;
		hint?: string;
		active: boolean;
		onclick: () => void;
	}

	let { label, count, tone = '', hint, active, onclick }: Props = $props();
</script>

<button
	type="button"
	class={[
		'flex cursor-pointer items-center justify-between gap-2 rounded-box px-4 py-3 text-left transition-colors',
		active ? 'bg-primary/15 ring-1 ring-primary/50' : 'bg-base-200 hover:bg-base-300'
	]}
	aria-pressed={active}
	{onclick}
>
	<span class="min-w-0">
		<span class="block truncate text-sm text-base-content/70">{label}</span>
		{#if hint}<span class="block text-xs text-base-content/60">{hint}</span>{/if}
	</span>
	<span class={['text-xl font-bold tabular-nums', count ? tone : '']}>{count ?? '–'}</span>
</button>

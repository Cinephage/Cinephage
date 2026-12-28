<script lang="ts">
	import * as m from '#lib/paraglide/messages.js';
	/**
	 * Reusable horizontal segmented bar for proportional breakdowns.
	 * Each segment is labeled, sized by value, and color-coded.
	 * Optional onSegmentClick enables drill-down (segment + legend become buttons).
	 * Optional segmentHref makes segment + legend real links instead, so a
	 * drill-down can be opened in another tab.
	 */

	type Segment = {
		label: string;
		value: number;
		colorClass?: string; // tailwind bg-* class; defaults rotate through semantic colors
	};

	interface Props {
		segments: Segment[];
		totalLabel?: string; // optional caption like "67 items"
		showLegend?: boolean; // default true
		variant?: 'thin' | 'default'; // thin = h-2, default = h-3
		onSegmentClick?: (segment: { label: string; value: number }) => void;
		segmentHref?: (segment: { label: string; value: number }) => string | null | undefined;
		valueFormatter?: (value: number) => string; // defaults to String(value); pass formatBytes for storage charts
	}

	let {
		segments,
		totalLabel,
		showLegend = true,
		variant = 'default',
		onSegmentClick,
		segmentHref,
		valueFormatter = (v: number) => String(v)
	}: Props = $props();

	const DEFAULT_COLORS = [
		'bg-primary',
		'bg-secondary',
		'bg-accent',
		'bg-info',
		'bg-warning',
		'bg-error',
		'bg-success'
	];

	const total = $derived(segments.reduce((sum, s) => sum + s.value, 0));

	const normalizedSegments = $derived(
		segments
			.filter((s) => s.value > 0)
			.map((s, i) => ({
				label: s.label,
				value: s.value,
				colorClass: s.colorClass ?? DEFAULT_COLORS[i % DEFAULT_COLORS.length],
				widthPercent: total > 0 ? (s.value / total) * 100 : 0,
				href: segmentHref?.({ label: s.label, value: s.value }) ?? null
			}))
	);

	const barHeightClass = $derived(variant === 'thin' ? 'h-2' : 'h-3');

	function segmentKeydown(e: KeyboardEvent, segment: { label: string; value: number }): void {
		if (e.key === 'Enter' || e.key === ' ') {
			e.preventDefault();
			onSegmentClick?.({ label: segment.label, value: segment.value });
		}
	}
</script>

{#if normalizedSegments.length === 0}
	<div class="text-xs text-base-content/40">{m.storage_noData()}</div>
{:else}
	<div class="flex flex-col gap-2">
		<div class="flex {barHeightClass} w-full overflow-hidden rounded-full bg-base-300/60">
			{#each normalizedSegments as segment (segment.label)}
				{#if segment.href}
					<a
						href={segment.href}
						class="{segment.colorClass} h-full transition-all hover:opacity-80"
						style="width: {segment.widthPercent}%"
						title="{segment.label}: {valueFormatter(segment.value)}"
						aria-label={m.storage_valueOf({
							label: segment.label,
							value: valueFormatter(segment.value),
							total: valueFormatter(total)
						})}
					></a>
				{:else if onSegmentClick}
					<div
						class="{segment.colorClass} h-full cursor-pointer transition-all hover:opacity-80"
						style="width: {segment.widthPercent}%"
						title="{segment.label}: {valueFormatter(segment.value)}"
						role="button"
						tabindex={0}
						aria-label={m.storage_valueOf({
							label: segment.label,
							value: valueFormatter(segment.value),
							total: valueFormatter(total)
						})}
						onclick={() => onSegmentClick({ label: segment.label, value: segment.value })}
						onkeydown={(e) => segmentKeydown(e, segment)}
					></div>
				{:else}
					<div
						class="{segment.colorClass} h-full transition-all"
						style="width: {segment.widthPercent}%"
						title="{segment.label}: {valueFormatter(segment.value)}"
						role="img"
						aria-label={m.storage_valueOf({
							label: segment.label,
							value: valueFormatter(segment.value),
							total: valueFormatter(total)
						})}
					></div>
				{/if}
			{/each}
		</div>
		{#if showLegend}
			<div class="flex flex-wrap gap-x-3 gap-y-1 text-xs text-base-content/70">
				{#each normalizedSegments as segment (segment.label)}
					{#if segment.href}
						<a href={segment.href} class="inline-flex items-center gap-1.5 hover:underline">
							<span class="inline-block h-2.5 w-2.5 rounded-full {segment.colorClass}"></span>
							{segment.label}
							<span class="text-base-content/50">({valueFormatter(segment.value)})</span>
						</a>
					{:else if onSegmentClick}
						<span
							class="inline-flex cursor-pointer items-center gap-1.5 hover:underline"
							role="button"
							tabindex={0}
							onclick={() => onSegmentClick({ label: segment.label, value: segment.value })}
							onkeydown={(e) => segmentKeydown(e, segment)}
						>
							<span class="inline-block h-2.5 w-2.5 rounded-full {segment.colorClass}"></span>
							{segment.label}
							<span class="text-base-content/50">({valueFormatter(segment.value)})</span>
						</span>
					{:else}
						<span class="inline-flex items-center gap-1.5">
							<span class="inline-block h-2.5 w-2.5 rounded-full {segment.colorClass}"></span>
							{segment.label}
							<span class="text-base-content/50">({valueFormatter(segment.value)})</span>
						</span>
					{/if}
				{/each}
				{#if totalLabel}
					<span class="ml-auto text-base-content/50">{totalLabel}</span>
				{/if}
			</div>
		{/if}
	</div>
{/if}

<script lang="ts">
	import * as m from '#lib/paraglide/messages.js';
	import { SvelteSet } from 'svelte/reactivity';
	import { ShieldCheck, AlertTriangle } from '@lucide/svelte';
	import { SettingsSection } from '#lib/components/ui/settings/index.js';
	import InsightCard from './InsightCard.svelte';
	import InsightDetailModal from './InsightDetailModal.svelte';
	import type { Insight } from './utils.js';

	interface Props {
		title: string;
		insights: Insight[];
	}

	let { title, insights }: Props = $props();

	let dismissedIds = new SvelteSet<string>();
	let selectedInsight = $state<Insight | null>(null);

	const visibleInsights = $derived(insights.filter((i) => !dismissedIds.has(i.id)));

	const criticalCount = $derived(visibleInsights.filter((i) => i.severity === 'critical').length);

	function handleInsightDismissed(id: string) {
		dismissedIds.add(id);
		selectedInsight = null;
	}
</script>

<SettingsSection {title} variant="flat">
	{#if visibleInsights.length === 0}
		<div class="flex items-center gap-3 py-4 text-base-content/60">
			<ShieldCheck class="h-5 w-5 text-success" />
			<span>{m.storage_insight_allHealthy()}</span>
		</div>
	{:else}
		{#if criticalCount > 0}
			<div class="mb-3 flex items-center gap-2 text-sm text-error">
				<AlertTriangle class="h-4 w-4" />
				<span>{m.storage_insight_criticalNeed({ count: criticalCount })}</span>
			</div>
		{/if}
		<div class="grid gap-2 xl:grid-cols-2 xl:[&>:last-child:nth-child(odd)]:col-span-2">
			{#each visibleInsights as insight (insight.id)}
				<InsightCard
					{insight}
					onOpen={() => (selectedInsight = insight)}
					onDismissed={() => dismissedIds.add(insight.id)}
				/>
			{/each}
		</div>
	{/if}
</SettingsSection>

<InsightDetailModal
	open={selectedInsight !== null}
	insight={selectedInsight}
	onClose={() => (selectedInsight = null)}
	onDismissed={handleInsightDismissed}
/>

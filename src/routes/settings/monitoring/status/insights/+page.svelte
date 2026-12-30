<script lang="ts">
	import * as m from '#lib/paraglide/messages.js';
	import { SettingsPage } from '#lib/components/ui/settings/index.js';
	import StatusTabs from '#lib/components/settings/StatusTabs.svelte';
	import InsightsPanel from '#lib/components/storage/InsightsPanel.svelte';
	import type { PageData } from './$types';

	let { data }: { data: PageData } = $props();

	const activeInsights = $derived(data.allInsights.filter((i) => !i.dismissedAt));
	const dismissedInsights = $derived(data.allInsights.filter((i) => i.dismissedAt));
</script>

<svelte:head>
	<title>{m.status_insights_title()}</title>
</svelte:head>

<SettingsPage
	title={m.status_insights_title()}
	subtitle={m.status_insights_subtitle()}
	backHref="/settings/monitoring/status"
	backLabel={m.nav_storageMaintenance()}
>
	<StatusTabs active="insights" />
	<InsightsPanel title={m.common_active()} insights={activeInsights} />

	{#if dismissedInsights.length > 0}
		<InsightsPanel title={m.status_insights_dismissedTitle()} insights={dismissedInsights} />
	{/if}
</SettingsPage>

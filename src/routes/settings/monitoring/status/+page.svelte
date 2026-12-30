<script lang="ts">
	import * as m from '#lib/paraglide/messages.js';
	import { HardDrive, RefreshCw, Database } from '@lucide/svelte';
	import { SettingsPage } from '#lib/components/ui/settings/index.js';
	import StatusTabs from '#lib/components/settings/StatusTabs.svelte';
	import {
		StorageDashboard,
		RankedList,
		InsightDetailModal
	} from '#lib/components/storage/index.js';
	import type { Insight } from '#lib/components/storage/utils.js';
	import { layoutState } from '#lib/layout.svelte.js';
	import { refreshAll } from '$app/navigation';
	import { toasts } from '#lib/stores/toast.svelte.js';
	import { scanLibrary } from '#lib/api/library.js';
	import { syncMediaServerStats } from '#lib/api/settings.js';
	import { formatBytes } from '#lib/utils/format.js';
	import type { PageData } from './$types';

	let { data }: { data: PageData } = $props();

	type ScanSuccess = { message: string; unmatchedCount: number };

	// One-shot feedback for the most recent user-triggered action. Ongoing
	// scan/sync state lives in layoutState so it survives sub-page navigation;
	// these flags are only for transient messages tied to this dashboard view.
	let scanError = $state<string | null>(null);
	let scanSuccess = $state<ScanSuccess | null>(null);

	let scanStarting = $state(false);
	let scanStartTimeout: ReturnType<typeof setTimeout> | null = null;
	let syncStarting = $state(false);
	const isScanning = $derived(layoutState.scanInProgress || scanStarting);
	const isSyncing = $derived(layoutState.mediaServerSyncing || syncStarting);

	// Once the SSE confirms the scan is underway, hand off from scanStarting to
	// layoutState.scanInProgress so the button stays in "Scanning..." without a
	// brief reset between the API return and the SSE event.
	$effect(() => {
		if (layoutState.scanInProgress && scanStarting) {
			if (scanStartTimeout !== null) {
				clearTimeout(scanStartTimeout);
				scanStartTimeout = null;
			}
			scanStarting = false;
		}
	});

	let selectedInsight = $state<Insight | null>(null);

	function handleDashboardInsightClick(insight: Insight) {
		selectedInsight = insight;
	}

	function resetScanState() {
		scanError = null;
		scanSuccess = null;
	}

	async function triggerLibraryScan(rootFolderId?: string) {
		resetScanState();
		if (scanStartTimeout !== null) {
			clearTimeout(scanStartTimeout);
			scanStartTimeout = null;
		}
		scanStarting = true;
		try {
			await scanLibrary(rootFolderId ? { rootFolderId } : { fullScan: true });
			toasts.info(m.settings_general_scanQueued());
			// Keep scanStarting=true until SSE scanStart confirms the job is running.
			// Fallback: clear after 15s in case the SSE event never arrives.
			scanStartTimeout = setTimeout(() => {
				scanStarting = false;
				scanStartTimeout = null;
			}, 15_000);
		} catch (error) {
			scanError = error instanceof Error ? error.message : m.settings_general_failedToStartScan();
			scanStarting = false;
		}
	}

	async function triggerServerSync() {
		syncStarting = true;
		try {
			await syncMediaServerStats();
		} catch (error) {
			toasts.error(error instanceof Error ? error.message : m.status_sync_failed());
		} finally {
			syncStarting = false;
		}
	}
</script>

<svelte:head>
	<title>{m.settings_ia_statusLabel()} - Cinephage</title>
</svelte:head>

<SettingsPage title={m.settings_ia_statusLabel()} subtitle={m.status_dashboard_subtitle()}>
	<StatusTabs active="overview" />
	{#snippet actions()}
		<div class="flex flex-wrap gap-2">
			<button
				type="button"
				class="btn gap-2 btn-primary btn-sm"
				onclick={() => void triggerLibraryScan()}
				disabled={isScanning || data.rootFolders.length === 0}
			>
				{#if isScanning}
					<RefreshCw class="h-4 w-4 animate-spin" />
					{m.settings_general_scanning()}
				{:else}
					<HardDrive class="h-4 w-4" />
					{m.settings_general_scanLibraries()}
				{/if}
			</button>
			{#if data.servers?.length > 0}
				{const enabledServerCount = $derived(data.servers.filter((s) => s.enabled).length)}
				<button
					type="button"
					class="btn gap-2 btn-outline btn-sm"
					onclick={() => void triggerServerSync()}
					disabled={isSyncing || enabledServerCount === 0}
					title={enabledServerCount === 0 ? m.status_noEnabledServers() : undefined}
				>
					<RefreshCw class="h-4 w-4 {isSyncing ? 'animate-spin' : ''}" />
					{isSyncing ? m.livetv_accountTable_syncingStatus() : m.status_syncServers()}
				</button>
			{/if}
		</div>
	{/snippet}

	<StorageDashboard
		storage={data.storage}
		libraryBreakdown={data.storage.libraryBreakdown}
		rootFolderBreakdown={data.storage.rootFolderBreakdown}
		insights={data.insights}
		mediaServerStats={data.mediaServerStats}
		topMovies={data.topMovies}
		topShows={data.topShows}
		{scanError}
		{scanSuccess}
		serverStatuses={data.serverStatuses}
		onOpenInsight={handleDashboardInsightClick}
	/>

	<!-- Largest Files -->
	{#if data.largestItems.length > 0}
		<RankedList
			title={m.status_largestFiles()}
			icon={Database}
			iconClass="text-secondary"
			items={data.largestItems}
			detail={(item) => `${item.videoCodec?.toUpperCase() ?? '?'} \u00B7 ${item.resolution ?? '?'}`}
			aside={(item) => formatBytes(item.fileSize ?? 0)}
		/>
	{/if}
</SettingsPage>

<InsightDetailModal
	open={selectedInsight !== null}
	insight={selectedInsight}
	onClose={() => (selectedInsight = null)}
	onDismissed={() => void refreshAll()}
/>

<script lang="ts">
	import { resolvePath } from '#lib/utils/routing.js';
	import { SvelteSet } from 'svelte/reactivity';
	import {
		HardDrive,
		ShieldCheck,
		AlertTriangle,
		Library as LibraryIcon,
		BarChart3,
		RefreshCw,
		CheckCircle,
		ChevronRight,
		ChevronDown,
		TrendingUp,
		Database,
		EighthNotes
	} from '@lucide/svelte';
	import type { StorageSummary, ScanSuccess, ServerStatus } from './utils.js';
	import type { LibraryBreakdownItem, RootFolderBreakdownItem } from './utils.js';
	import {
		formatBytes,
		formatTimestamp,
		getRootFolderTotalBytes,
		getScanTone,
		getServerTypeBadgeClass,
		getSyncStatusColor
	} from './utils.js';
	import StorageTile from './StorageTile.svelte';
	import { BreakdownBar } from '#lib/components/ui/index.js';

	type BreakdownItem = { label: string; count: number };

	type MediaListItem = {
		title: string;
		seriesName: string | null;
		playCount?: number | null;
		fileSize?: number | null;
		/** Server-computed label (stored parsed resolution, else probed width x height). */
		resolution?: string | null;
		videoCodec?: string | null;
		itemType: string;
	};

	type Insight = {
		id: string;
		insightType: string;
		severity: 'info' | 'warning' | 'critical';
		title: string;
		summary: string | null;
		reclaimableBytes: number | null;
		detailsJson: string | null;
		itemCount: number;
	};

	interface Props {
		storage: StorageSummary;
		libraryBreakdown: LibraryBreakdownItem[];
		rootFolderBreakdown: RootFolderBreakdownItem[];
		insights: Insight[];
		mediaServerStats: {
			uniqueItems: number;
			totalPlays: number;
			resolutionBreakdown: BreakdownItem[];
			codecBreakdown: BreakdownItem[];
			hdrBreakdown: BreakdownItem[];
			audioCodecBreakdown: BreakdownItem[];
			music: {
				plays: number;
				tracks: number;
				topArtists: Array<{ name: string; plays: number }>;
				topAlbums: Array<{ artist: string | null; album: string; plays: number; tracks: number }>;
				formatBreakdown: BreakdownItem[];
			};
		};
		topItems: MediaListItem[];
		largestItems: MediaListItem[];
		scanError: string | null;
		scanSuccess: ScanSuccess | null;
		serverStatuses: ServerStatus[];
		onOpenInsight?: (insight: Insight) => void;
	}

	let {
		storage,
		libraryBreakdown,
		rootFolderBreakdown,
		insights,
		mediaServerStats,
		topItems,
		largestItems,
		scanError,
		scanSuccess,
		serverStatuses,
		onOpenInsight
	}: Props = $props();

	// --- Tile computations ---
	// Capacity counts each filesystem once (folders sharing a volume share
	// it), and separates media Cinephage tracks from everything else on disk.
	const totalCapacity = $derived(storage.capacity.totalBytes);
	const filesystemUsedBytes = $derived(storage.capacity.usedBytes);
	const otherUsedBytes = $derived(Math.max(0, filesystemUsedBytes - storage.totalUsedBytes));
	const capacityPercent = $derived(
		totalCapacity > 0 ? Math.round((filesystemUsedBytes / totalCapacity) * 100) : 0
	);
	const folderCount = $derived(rootFolderBreakdown.length);
	const filesystemCount = $derived(storage.capacity.filesystemCount);

	const criticalCount = $derived(insights.filter((i) => i.severity === 'critical').length);
	const warningCount = $derived(insights.filter((i) => i.severity === 'warning').length);

	const healthStatus = $derived(
		criticalCount > 0 ? 'error' : warningCount > 0 ? 'warning' : 'success'
	);
	const healthLabel = $derived(
		criticalCount > 0
			? `${criticalCount} critical`
			: warningCount > 0
				? `${warningCount} warning`
				: 'Healthy'
	);

	const libraryCount = $derived(libraryBreakdown.length);
	const totalItems = $derived(libraryBreakdown.reduce((sum, l) => sum + l.itemCount, 0));

	const belowCutoffCount = $derived(
		insights.find((i) => i.insightType === 'quality-below-cutoff')?.itemCount ?? 0
	);

	// --- Chart segment data ---
	const storageTypeSegments = $derived(
		[
			{ label: 'Movies', value: storage.moviesUsedBytes, colorClass: 'bg-primary' },
			{ label: 'TV', value: storage.tvUsedBytes, colorClass: 'bg-secondary' },
			{ label: 'Subtitles', value: storage.subtitlesUsedBytes, colorClass: 'bg-accent' }
		].filter((s) => s.value > 0)
	);

	const libraryStorageSegments = $derived(
		libraryBreakdown
			.filter((l) => l.usedBytes > 0)
			.map((l) => ({ label: l.name, value: l.usedBytes }))
	);

	const resolutionSegments = $derived(
		mediaServerStats.resolutionBreakdown.map((r) => ({ label: r.label, value: r.count }))
	);
	const resolutionFileCount = $derived(resolutionSegments.reduce((sum, s) => sum + s.value, 0));
	const codecSegments = $derived(
		mediaServerStats.codecBreakdown.map((c) => ({ label: c.label, value: c.count }))
	);
	const hdrSegments = $derived(
		mediaServerStats.hdrBreakdown.map((h) => ({ label: h.label, value: h.count }))
	);
	const audioSegments = $derived(
		mediaServerStats.audioCodecBreakdown.map((a) => ({ label: a.label, value: a.count }))
	);

	function severityDot(sev: string): string {
		return sev === 'critical' ? 'bg-error' : sev === 'warning' ? 'bg-warning' : 'bg-info';
	}

	const topInsights = $derived(insights.slice(0, 5));

	// The Sync Status tile must show the most recent media-server SYNC time,
	// not the library disk SCAN time (storage.health.lastScan is a different,
	// unrelated background job) - derive it from serverStatuses, which is
	// already filtered to enabled servers only.
	const lastServerSyncAt = $derived.by(() => {
		const timestamps = serverStatuses
			.map((s) => s.lastSyncAt)
			.filter((t): t is string => t !== null);
		if (timestamps.length === 0) return null;
		return timestamps.reduce((latest, t) => (t > latest ? t : latest));
	});

	function mediaTitle(item: MediaListItem): string {
		return item.seriesName ?? item.title;
	}

	// Long titles are truncated with an ellipsis by default (keeps rows
	// aligned), but truncation alone can hide which title a row actually is.
	// Clicking a title toggles it to wrap and show the full text instead.
	// Keyed per-list so the same index in Most Played and Largest Files
	// expand independently.
	const expandedTopTitles = new SvelteSet<number>();
	const expandedLargestTitles = new SvelteSet<number>();

	function toggleExpanded(set: SvelteSet<number>, index: number): void {
		if (set.has(index)) {
			set.delete(index);
		} else {
			set.add(index);
		}
	}

	// Whether a title is actually clipped by `truncate` can only be known by
	// measuring the rendered DOM (scrollWidth vs clientWidth) - CSS alone
	// can't tell us this. Used to only show the click-to-expand affordance
	// (pointer cursor + chevron) on rows that are genuinely cut off, so a
	// short title that already fits doesn't look clickable for no reason.
	const truncatedTopTitles = new SvelteSet<number>();
	const truncatedLargestTitles = new SvelteSet<number>();

	function watchTruncation(
		node: HTMLElement,
		params: { expanded: boolean; onChange: (truncated: boolean) => void }
	) {
		function measure() {
			// Can't measure overflow while wrapped (expanded) - the text no
			// longer clips, so scrollWidth never exceeds clientWidth. Keep
			// whatever truncation state was last measured while collapsed.
			if (params.expanded) return;
			params.onChange(node.scrollWidth > node.clientWidth + 1);
		}
		const resizeObserver = new ResizeObserver(measure);
		resizeObserver.observe(node);
		// Layout isn't settled until after the initial paint.
		requestAnimationFrame(measure);
		return {
			update(newParams: typeof params) {
				params = newParams;
				measure();
			},
			destroy() {
				resizeObserver.disconnect();
			}
		};
	}

	const baseUrl = resolvePath('/settings/monitoring/status');

	// Chart card helper - keeps the repeated pattern DRY
	const chartSections = $derived(
		[
			{
				title: 'Storage by Type',
				segments: storageTypeSegments,
				totalLabel: formatBytes(storage.totalUsedBytes),
				formatValues: true
			},
			{
				title: 'Storage by Library',
				segments: libraryStorageSegments,
				totalLabel: `${formatBytes(storage.totalUsedBytes)} \u00B7 ${libraryCount} libraries`,
				formatValues: true
			},
			{
				title: 'Resolution',
				segments: resolutionSegments,
				// Segments count movie and episode files, so the total does too.
				totalLabel: `${resolutionFileCount} file${resolutionFileCount === 1 ? '' : 's'}`,
				formatValues: false
			},
			{
				title: 'Video Codec',
				segments: codecSegments,
				totalLabel: `${codecSegments.length} codecs`,
				formatValues: false
			},
			{
				title: 'HDR / SDR',
				segments: hdrSegments,
				totalLabel: `${hdrSegments.length} formats`,
				formatValues: false
			},
			{
				title: 'Audio Codec',
				segments: audioSegments,
				totalLabel: `${audioSegments.length} codecs`,
				formatValues: false
			}
		].filter((c) => c.segments.length > 0)
	);
</script>

<!-- Scan alerts (transient one-shot feedback) -->
{#if scanError}
	<div class="mb-4 alert alert-error">
		<AlertTriangle class="h-5 w-5" />
		<span>{scanError}</span>
	</div>
{/if}

{#if scanSuccess}
	<div class="mb-4 alert alert-success">
		<CheckCircle class="h-5 w-5" />
		<span>{scanSuccess.message}</span>
	</div>
{/if}

<!-- SCAN STATUS BAR -->
<div
	class="mb-4 flex flex-col gap-3 rounded-lg border border-base-300 bg-base-100 px-4 py-3 sm:flex-row sm:items-center sm:justify-between"
>
	<div class="flex items-center gap-3 text-sm">
		<span class="inline-block h-2 w-2 rounded-full {getScanTone(storage.health.lastScan?.status)}"
		></span>
		{#if storage.health.lastScan}
			<span class="text-base-content/70">
				Last scan: <strong class="text-base-content"
					>{formatTimestamp(
						storage.health.lastScan.completedAt ?? storage.health.lastScan.startedAt
					)}</strong
				>
			</span>
		{:else}
			<span class="text-base-content/50">No scan history</span>
		{/if}
	</div>
	{#if serverStatuses.length > 0}
		<div class="flex flex-wrap gap-2">
			{#each serverStatuses as server (server.serverId)}
				<span class="inline-flex items-center gap-1.5 text-xs text-base-content/70">
					<span class="badge badge-xs {getServerTypeBadgeClass(server.serverType)}"></span>
					<span>{server.serverName}</span>
					<span
						class="badge badge-xs {getSyncStatusColor(server.lastSyncStatus, server.lastSyncAt)}"
						>{server.lastSyncStatus ?? 'pending'}</span
					>
				</span>
			{/each}
		</div>
	{/if}
</div>

<!-- KPI TILE GRID -->
<div class="grid grid-cols-[repeat(auto-fit,minmax(160px,1fr))] gap-3 sm:gap-4">
	<StorageTile
		icon={HardDrive}
		iconClass="bg-primary/10 text-primary"
		label="Capacity"
		value={formatBytes(storage.totalUsedBytes)}
		context={totalCapacity > 0
			? `tracked \u00B7 ${capacityPercent}% of ${formatBytes(totalCapacity)} used \u00B7 ${filesystemCount} disk${filesystemCount === 1 ? '' : 's'}`
			: `${folderCount} folder${folderCount === 1 ? '' : 's'}`}
		href={`${baseUrl}/folders`}
		miniSegments={totalCapacity > 0
			? [
					{ value: storage.totalUsedBytes, colorClass: 'bg-primary' },
					{ value: otherUsedBytes, colorClass: 'bg-warning/60' },
					{ value: storage.capacity.freeBytes, colorClass: 'bg-base-content/10' }
				]
			: undefined}
	/>
	<StorageTile
		icon={ShieldCheck}
		iconClass={healthStatus === 'success'
			? 'bg-success/10 text-success'
			: healthStatus === 'warning'
				? 'bg-warning/10 text-warning'
				: 'bg-error/10 text-error'}
		label="Health Insights"
		value={healthLabel}
		context={insights.length > 0
			? `${insights.length} insight${insights.length === 1 ? '' : 's'}`
			: 'No issues'}
		href={`${baseUrl}/insights`}
		statusDot={healthStatus}
	/>
	<StorageTile
		icon={LibraryIcon}
		iconClass="bg-secondary/10 text-secondary"
		label="Libraries"
		value={String(libraryCount)}
		context={`${totalItems} item${totalItems === 1 ? '' : 's'} tracked`}
		href={`${baseUrl}/libraries`}
	/>
	<StorageTile
		icon={BarChart3}
		iconClass="bg-accent/10 text-accent"
		label="Playback"
		value={mediaServerStats.totalPlays > 0
			? `${mediaServerStats.totalPlays} total plays`
			: serverStatuses.length === 0
				? 'No media server'
				: 'No play data'}
		context={mediaServerStats.uniqueItems > 0
			? `${mediaServerStats.uniqueItems} items tracked`
			: belowCutoffCount > 0
				? `${belowCutoffCount} below cutoff`
				: 'No quality data'}
		href={`${baseUrl}/media`}
	/>
	<StorageTile
		icon={RefreshCw}
		iconClass="bg-info/10 text-info"
		label="Sync Status"
		value={lastServerSyncAt ? formatTimestamp(lastServerSyncAt) : 'Never'}
		context={serverStatuses.length > 0
			? `${serverStatuses.length} server${serverStatuses.length === 1 ? '' : 's'} \u00B7 ${serverStatuses.filter((s) => s.lastSyncStatus === 'completed').length} synced`
			: 'No servers'}
	/>
</div>

<!-- CHARTS GRID (auto-fit) -->
{#if chartSections.length > 0}
	<div class="mt-4 grid grid-cols-[repeat(auto-fit,minmax(240px,1fr))] gap-3">
		{#each chartSections as section (section.title)}
			<div class="card bg-base-200 p-3">
				<div class="mb-2 flex items-center justify-between">
					<h3 class="text-xs font-semibold tracking-wide text-base-content/60 uppercase">
						{section.title}
					</h3>
					<span class="text-xs text-base-content/40">{section.totalLabel}</span>
				</div>
				<BreakdownBar
					segments={section.segments}
					variant="thin"
					showLegend={true}
					valueFormatter={section.formatValues ? formatBytes : undefined}
				/>
			</div>
		{/each}
	</div>
{/if}

{#if mediaServerStats.music && mediaServerStats.music.tracks > 0}
	<div class="card mt-4 bg-base-200 p-3">
		<div class="mb-3 flex flex-wrap items-center justify-between gap-2">
			<h3
				class="flex items-center gap-1.5 text-xs font-semibold tracking-wide text-base-content/60 uppercase"
			>
				<EighthNotes class="h-3.5 w-3.5 text-accent" />
				Music
			</h3>
			<span class="text-xs text-base-content/40">
				{mediaServerStats.music.plays} plays · {mediaServerStats.music.tracks} tracks
			</span>
		</div>
		<div class="grid gap-4 sm:grid-cols-2">
			<div>
				<p class="mb-1.5 text-[11px] font-semibold tracking-wide text-base-content/40 uppercase">
					Top artists
				</p>
				{#if mediaServerStats.music.topArtists.length === 0}
					<p class="text-xs text-base-content/40">No plays yet</p>
				{:else}
					{#each mediaServerStats.music.topArtists as artist (artist.name)}
						<div class="flex items-center justify-between gap-2 py-0.5 text-sm">
							<span class="truncate">{artist.name}</span>
							<span class="shrink-0 text-xs text-base-content/50">{artist.plays}</span>
						</div>
					{/each}
				{/if}
			</div>
			<div>
				<p class="mb-1.5 text-[11px] font-semibold tracking-wide text-base-content/40 uppercase">
					Top albums
				</p>
				{#if mediaServerStats.music.topAlbums.length === 0}
					<p class="text-xs text-base-content/40">No plays yet</p>
				{:else}
					{#each mediaServerStats.music.topAlbums as album (`${album.artist}-${album.album}`)}
						<div class="flex items-center justify-between gap-2 py-0.5 text-sm">
							<div class="min-w-0">
								<div class="truncate">{album.album}</div>
								<div class="truncate text-[11px] text-base-content/40">
									{album.artist ?? 'Unknown'} · {album.tracks} tracks
								</div>
							</div>
							<span class="shrink-0 text-xs text-base-content/50">{album.plays}</span>
						</div>
					{/each}
				{/if}
			</div>
		</div>
		{#if mediaServerStats.music.formatBreakdown.length > 0}
			<div class="mt-3 flex flex-wrap items-center gap-1.5 border-t border-base-300 pt-2">
				<span class="text-[11px] text-base-content/40">Formats</span>
				{#each mediaServerStats.music.formatBreakdown as format (format.label)}
					<span class="badge badge-ghost badge-xs">{format.label} · {format.count}</span>
				{/each}
			</div>
		{/if}
	</div>
{/if}

<!-- MAIN BODY: Lists + Insights sidebar -->
<div
	class="mt-4 grid gap-4 lg:grid-cols-3 lg:[grid-template-areas:'main_main_insights'_'main_main_disk']"
>
	<!-- Priority Insights: first in DOM so it leads on mobile (stacked, single
	column); grid-area placement overrides this back to the sidebar on lg+.
	min-w-0 overrides the grid item's default min-width:auto, which otherwise
	lets a long nowrap string deep inside (e.g. a long media title) force this
	whole column wider than the viewport instead of letting truncate clip it. -->
	<div class="min-w-0 space-y-2 lg:[grid-area:insights]">
		<h3 class="text-sm font-semibold text-base-content/70">Priority Insights</h3>
		{#if topInsights.length === 0}
			<div
				class="flex items-center gap-2 rounded-lg border border-success/20 bg-success/5 p-3 text-sm text-base-content/60"
			>
				<CheckCircle class="h-4 w-4 shrink-0 text-success" />
				<span>Everything looks healthy</span>
			</div>
		{:else}
			{#each topInsights as insight (insight.id)}
				<button
					type="button"
					onclick={() => onOpenInsight?.(insight)}
					class="flex w-full items-center gap-2.5 rounded-lg border border-base-300 bg-base-200/50 p-2.5 text-left transition-colors hover:bg-base-300/50"
				>
					<span
						class={`inline-block h-2 w-2 shrink-0 rounded-full ${severityDot(insight.severity)}`}
					></span>
					<span class="min-w-0 flex-1 truncate text-sm text-base-content">{insight.title}</span>
					{#if insight.itemCount > 1}
						<span class="shrink-0 text-xs font-medium text-base-content/50"
							>{insight.itemCount}</span
						>
					{/if}
					<ChevronRight class="h-3.5 w-3.5 shrink-0 text-base-content/30" />
				</button>
			{/each}
		{/if}
	</div>

	<!-- Most Played + Largest Files -->
	<div class="min-w-0 space-y-4 lg:[grid-area:main]">
		<!-- Top Played Items -->
		<div class="card bg-base-200">
			<div class="flex items-center gap-2 border-b border-base-300 p-3">
				<TrendingUp class="h-4 w-4 text-primary" />
				<h3 class="text-sm font-semibold text-base-content/70">Most Played</h3>
			</div>
			{#if topItems.length > 0}
				<div class="divide-y divide-base-300">
					{#each topItems as item, i (i)}
						{@const isExpanded = expandedTopTitles.has(i)}
						{@const isTruncated = truncatedTopTitles.has(i)}
						<div class="flex items-center gap-3 p-2.5">
							<span class="w-5 shrink-0 text-center text-sm font-bold text-base-content/30"
								>{i + 1}</span
							>
							<div class="min-w-0 flex-1">
								<div class="flex items-center gap-1">
									{#if isTruncated}
										<div
											role="button"
											tabindex="0"
											use:watchTruncation={{
												expanded: isExpanded,
												onChange: (t) => {
													if (t) truncatedTopTitles.add(i);
													else truncatedTopTitles.delete(i);
												}
											}}
											class="min-w-0 flex-1 cursor-pointer text-sm font-medium text-base-content {isExpanded
												? 'wrap-break-word'
												: 'truncate'}"
											onclick={() => toggleExpanded(expandedTopTitles, i)}
											onkeydown={(e) => {
												if (e.key === 'Enter' || e.key === ' ') {
													e.preventDefault();
													toggleExpanded(expandedTopTitles, i);
												}
											}}
											aria-expanded={isExpanded}
											title={isExpanded ? 'Click to collapse' : 'Click to show full title'}
										>
											{mediaTitle(item)}
										</div>
										<ChevronDown
											class="h-3 w-3 shrink-0 text-base-content/40 transition-transform {isExpanded
												? 'rotate-180'
												: ''}"
										/>
									{:else}
										<div
											use:watchTruncation={{
												expanded: isExpanded,
												onChange: (t) => {
													if (t) truncatedTopTitles.add(i);
													else truncatedTopTitles.delete(i);
												}
											}}
											class="min-w-0 flex-1 truncate text-sm font-medium text-base-content"
										>
											{mediaTitle(item)}
										</div>
									{/if}
								</div>
								<div class="text-xs text-base-content/50">
									{item.playCount} play{item.playCount === 1 ? '' : 's'}
								</div>
							</div>
							<span class="badge shrink-0 badge-ghost badge-sm">{item.resolution ?? '?'}</span>
						</div>
					{/each}
				</div>
			{:else if serverStatuses.length === 0}
				<div class="flex flex-col items-center gap-1 px-4 py-6 text-center">
					<p class="text-sm text-base-content/60">No media server connected.</p>
					<p class="text-xs text-base-content/40">
						Play counts come from your media server - <a
							href={resolvePath('/settings/integrations/media-browsers')}
							class="link">connect and enable one</a
						> to see your most played titles here.
					</p>
				</div>
			{:else}
				<div class="flex flex-col items-center gap-1 px-4 py-6 text-center">
					<p class="text-sm text-base-content/60">No play data yet.</p>
					<p class="text-xs text-base-content/40">
						This updates once your media server reports watch history.
					</p>
				</div>
			{/if}
		</div>

		<!-- Largest Files -->
		{#if largestItems.length > 0}
			<div class="card bg-base-200">
				<div class="flex items-center gap-2 border-b border-base-300 p-3">
					<Database class="h-4 w-4 text-secondary" />
					<h3 class="text-sm font-semibold text-base-content/70">Largest Files</h3>
				</div>
				<div class="divide-y divide-base-300">
					{#each largestItems as item, i (i)}
						{@const isExpanded = expandedLargestTitles.has(i)}
						{@const isTruncated = truncatedLargestTitles.has(i)}
						<div class="flex items-center gap-3 p-2.5">
							<span class="w-5 shrink-0 text-center text-sm font-bold text-base-content/30"
								>{i + 1}</span
							>
							<div class="min-w-0 flex-1">
								<div class="flex items-center gap-1">
									{#if isTruncated}
										<div
											role="button"
											tabindex="0"
											use:watchTruncation={{
												expanded: isExpanded,
												onChange: (t) => {
													if (t) truncatedLargestTitles.add(i);
													else truncatedLargestTitles.delete(i);
												}
											}}
											class="min-w-0 flex-1 cursor-pointer text-sm font-medium text-base-content {isExpanded
												? 'wrap-break-word'
												: 'truncate'}"
											onclick={() => toggleExpanded(expandedLargestTitles, i)}
											onkeydown={(e) => {
												if (e.key === 'Enter' || e.key === ' ') {
													e.preventDefault();
													toggleExpanded(expandedLargestTitles, i);
												}
											}}
											aria-expanded={isExpanded}
											title={isExpanded ? 'Click to collapse' : 'Click to show full title'}
										>
											{mediaTitle(item)}
										</div>
										<ChevronDown
											class="h-3 w-3 shrink-0 text-base-content/40 transition-transform {isExpanded
												? 'rotate-180'
												: ''}"
										/>
									{:else}
										<div
											use:watchTruncation={{
												expanded: isExpanded,
												onChange: (t) => {
													if (t) truncatedLargestTitles.add(i);
													else truncatedLargestTitles.delete(i);
												}
											}}
											class="min-w-0 flex-1 truncate text-sm font-medium text-base-content"
										>
											{mediaTitle(item)}
										</div>
									{/if}
								</div>
								<div class="text-xs text-base-content/50">
									{item.videoCodec?.toUpperCase() ?? '?'} &middot; {item.resolution ?? '?'}
								</div>
							</div>
							<span class="shrink-0 text-sm font-medium text-base-content"
								>{formatBytes(item.fileSize ?? 0)}</span
							>
						</div>
					{/each}
				</div>
			</div>
		{/if}

		<!-- Browse media link -->
		<div class="flex justify-end">
			<a href={`${baseUrl}/media`} class="btn gap-1 btn-ghost btn-sm">
				Browse all media
				<ChevronRight class="h-3.5 w-3.5" />
			</a>
		</div>
	</div>

	<!-- Per-Folder Disk Usage -->
	{#if rootFolderBreakdown.length > 0}
		<div class="min-w-0 space-y-2 lg:[grid-area:disk]">
			<h3 class="text-sm font-semibold text-base-content/70">Disk Usage</h3>
			<div class="card space-y-3 bg-base-200 p-3">
				{#each rootFolderBreakdown as folder (folder.id)}
					<!-- usedBytes is the tracked media attributed to this folder (by
					each item's own root folder). The bar's denominator is the
					filesystem's real size from statfs(), so space taken by other
					files on the volume shows as its own segment instead of
					inflating the tracked share. -->
					{@const total = getRootFolderTotalBytes(folder) ?? 0}
					{@const free = Math.min(Number(folder.freeSpaceBytes ?? 0), total)}
					{@const tracked = Math.min(folder.usedBytes, Math.max(0, total - free))}
					{@const other = Math.max(0, total - free - tracked)}
					<div>
						<div class="mb-1 flex items-center justify-between gap-2 text-xs">
							<span class="min-w-0 flex-1 truncate text-base-content/70">{folder.name}</span>
							<span class="shrink-0 text-base-content/50">
								{total > 0 ? `${Math.round(((total - free) / total) * 100)}%` : '?'}
							</span>
						</div>
						{#if total > 0}
							<div class="flex h-2 overflow-hidden rounded-full bg-base-300/60">
								<div
									class="h-full bg-primary"
									style="width: {(tracked / total) * 100}%"
									title={`Tracked media: ${formatBytes(folder.usedBytes)}`}
									role="img"
									aria-label={`${folder.name}: ${formatBytes(folder.usedBytes)} tracked media of ${formatBytes(total)}`}
								></div>
								<div
									class="h-full bg-warning/60"
									style="width: {(other / total) * 100}%"
									title={`Other files: ${formatBytes(other)}`}
									role="img"
									aria-label={`${formatBytes(other)} used by other files`}
								></div>
								<div
									class="h-full bg-success/30"
									style="width: {(free / total) * 100}%"
									title={`Free: ${formatBytes(free)}`}
									role="img"
									aria-label={`${formatBytes(free)} free`}
								></div>
							</div>
							<div class="mt-0.5 flex justify-between text-xs text-base-content/40">
								<span>{formatBytes(folder.usedBytes)} tracked</span>
								<span>{formatBytes(free)} free of {formatBytes(total)}</span>
							</div>
						{:else}
							<div class="flex h-2 items-center rounded-full bg-base-300/40">
								<span class="w-full text-center text-xs text-base-content/30">No disk data</span>
							</div>
						{/if}
					</div>
				{/each}
			</div>
			<a href={`${baseUrl}/folders`} class="btn w-full gap-1 btn-ghost btn-xs">
				Manage folders <ChevronRight class="h-3 w-3" />
			</a>
		</div>
	{/if}
</div>

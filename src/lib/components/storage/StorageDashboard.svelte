<script lang="ts">
	import * as m from '#lib/paraglide/messages.js';
	import { resolvePath } from '#lib/utils/routing.js';
	import {
		ShieldCheck,
		AlertTriangle,
		Library as LibraryIcon,
		BarChart3,
		CheckCircle,
		Film,
		Tv,
		EighthNotes
	} from '@lucide/svelte';
	import type {
		StorageSummary,
		ScanSuccess,
		ServerStatus,
		LibraryBreakdownItem,
		RootFolderBreakdownItem
	} from './utils.js';
	import {
		formatBytes,
		formatTimestamp,
		getScanTone,
		getServerTypeBadgeClass,
		getSyncStatusColor,
		insightTitle
	} from './utils.js';
	import DiskUsage from './DiskUsage.svelte';
	import StorageTile from './StorageTile.svelte';
	import RankedList, { type RankedListItem } from './RankedList.svelte';
	import { BreakdownBar } from '#lib/components/ui/index.js';

	type BreakdownItem = { label: string; count: number };

	type PlayedItem = RankedListItem & {
		playCount?: number;
		resolution: string | null;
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
		topMovies: PlayedItem[];
		topShows: PlayedItem[];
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
		topMovies,
		topShows,
		scanError,
		scanSuccess,
		serverStatuses,
		onOpenInsight
	}: Props = $props();

	const baseUrl = resolvePath('/settings/monitoring/status');

	/** Media Explorer filtered by one technical value (or other filter). */
	function mediaHref(params: Record<string, string>): string {
		return `${baseUrl}/media?${new URLSearchParams(params).toString()}`;
	}

	// --- Insights ---
	const criticalCount = $derived(insights.filter((i) => i.severity === 'critical').length);
	const warningCount = $derived(insights.filter((i) => i.severity === 'warning').length);
	const infoCount = $derived(insights.filter((i) => i.severity === 'info').length);
	const healthStatus = $derived(
		criticalCount > 0 ? 'error' : warningCount > 0 ? 'warning' : 'success'
	);
	const healthLabel = $derived(
		criticalCount > 0
			? m.storage_criticalCount({ count: criticalCount })
			: warningCount > 0
				? m.storage_warningCount({ count: warningCount })
				: m.status_healthy()
	);
	const priorityInsights = $derived(insights.slice(0, 3));
	const PRIORITY_LABELS = [
		m.storage_priorityHighest(),
		m.storage_priorityNext(),
		m.storage_priorityNext()
	];

	function severityDot(sev: string): string {
		return sev === 'critical' ? 'bg-error' : sev === 'warning' ? 'bg-warning' : 'bg-info';
	}

	// --- Compact cards ---
	const libraryCount = $derived(libraryBreakdown.length);
	const totalItems = $derived(libraryBreakdown.reduce((sum, l) => sum + l.itemCount, 0));
	const belowCutoffCount = $derived(
		insights.find((i) => i.insightType === 'quality-below-cutoff')?.itemCount ?? 0
	);

	// --- Charts ---
	type ChartSegment = { label: string; value: number; colorClass?: string; href?: string | null };

	const storageTypeSegments = $derived(
		(
			[
				{
					label: m.common_movies(),
					value: storage.moviesUsedBytes,
					colorClass: 'bg-primary',
					href: mediaHref({ type: 'movie' })
				},
				{
					label: m.blockedMedia_mediaTypeTV(),
					value: storage.tvUsedBytes,
					colorClass: 'bg-secondary',
					href: mediaHref({ type: 'tv' })
				},
				{
					label: m.nav_music(),
					value: storage.musicUsedBytes,
					colorClass: 'bg-info',
					href: mediaHref({ type: 'music' })
				},
				{
					label: m.bugreport_area_subtitles(),
					value: storage.subtitlesUsedBytes,
					colorClass: 'bg-accent',
					href: null
				}
			] satisfies ChartSegment[]
		).filter((s) => s.value > 0)
	);

	const libraryStorageSegments = $derived(
		libraryBreakdown
			.filter((l) => l.usedBytes > 0)
			.map((l): ChartSegment => ({
				label: l.name,
				value: l.usedBytes,
				href: mediaHref({ library: l.id })
			}))
	);

	function technicalSegments(items: BreakdownItem[], param: string): ChartSegment[] {
		return items.map((item) => ({
			label: item.label,
			value: item.count,
			href: mediaHref({ [param]: item.label })
		}));
	}

	const resolutionSegments = $derived(
		technicalSegments(mediaServerStats.resolutionBreakdown, 'resolution')
	);
	const resolutionFileCount = $derived(resolutionSegments.reduce((sum, s) => sum + s.value, 0));
	const codecSegments = $derived(technicalSegments(mediaServerStats.codecBreakdown, 'videoCodec'));
	const hdrSegments = $derived(technicalSegments(mediaServerStats.hdrBreakdown, 'hdrFormat'));
	const audioSegments = $derived(
		technicalSegments(mediaServerStats.audioCodecBreakdown, 'audioCodec')
	);

	const chartSections = $derived(
		[
			{
				title: m.storage_byType(),
				segments: storageTypeSegments,
				totalLabel: formatBytes(storage.totalUsedBytes),
				formatValues: true
			},
			{
				title: m.storage_byLibrary(),
				segments: libraryStorageSegments,
				totalLabel: `${formatBytes(storage.totalUsedBytes)} · ${m.storage_librariesCount({ count: libraryCount })}`,
				formatValues: true
			},
			{
				title: m.activity_filters_resolution(),
				segments: resolutionSegments,
				// Segments count movie and episode files, so the total does too.
				totalLabel: m.storage_filesCount({ count: resolutionFileCount }),
				formatValues: false
			},
			{
				title: m.library_movies_filterVideoCodec(),
				segments: codecSegments,
				totalLabel: m.storage_codecsCount({ count: codecSegments.length }),
				formatValues: false
			},
			{
				title: 'HDR / SDR',
				segments: hdrSegments,
				totalLabel: m.storage_formatsCount({ count: hdrSegments.length }),
				formatValues: false
			},
			{
				title: m.search_labelAudioCodec(),
				segments: audioSegments,
				totalLabel: m.storage_codecsCount({ count: audioSegments.length }),
				formatValues: false
			}
		].filter((c) => c.segments.length > 0)
	);

	const segmentHrefs = $derived(
		new Map(
			chartSections.map((section) => [
				section.title,
				new Map(section.segments.map((s) => [s.label, s.href ?? null]))
			])
		)
	);

	function playsLabel(count: number | undefined): string {
		return m.storage_playsCount({ count: count ?? 0 });
	}

	const lastScan = $derived(storage.health.lastScan);
	const lastScanResult = $derived.by(() => {
		if (!lastScan) return null;
		if (lastScan.status === 'failed') return lastScan.errorMessage ?? m.status_failed();
		if (lastScan.status !== 'completed') return lastScan.status;
		const parts = [m.storage_filesScanned({ count: lastScan.filesScanned })];
		if (lastScan.filesAdded > 0) parts.push(m.storage_addedCount({ count: lastScan.filesAdded }));
		if (lastScan.filesRemoved > 0)
			parts.push(m.storage_removedCount({ count: lastScan.filesRemoved }));
		if (lastScan.unmatchedFiles > 0)
			parts.push(m.storage_unmatchedCount({ count: lastScan.unmatchedFiles }));
		return parts.join(' · ');
	});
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

<!-- STATUS STRIP: library scan and media-server stats sync, each with its own
result and timestamp (one line per media server). -->
<div class="divide-y divide-base-300 rounded-lg border border-base-300 bg-base-100 text-sm">
	<div class="flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2.5">
		<span class="inline-block h-2 w-2 shrink-0 rounded-full {getScanTone(lastScan?.status)}"></span>
		<span class="font-medium text-base-content/80">{m.storage_libraryScan()}</span>
		{#if lastScan}
			<span class="min-w-0 truncate text-base-content/60">{lastScanResult}</span>
			<span class="ml-auto shrink-0 text-xs text-base-content/60">
				{formatTimestamp(lastScan.completedAt ?? lastScan.startedAt)}
			</span>
		{:else}
			<span class="text-base-content/60">{m.settings_general_noScanHistory()}</span>
		{/if}
	</div>
	{#if serverStatuses.length === 0}
		<div class="flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2.5">
			<span class="inline-block h-2 w-2 shrink-0 rounded-full bg-base-content/20"></span>
			<span class="font-medium text-base-content/80">{m.storage_statsSync()}</span>
			<span class="text-base-content/60">
				{m.storage_noServerConnect()}<a
					href={resolvePath('/settings/integrations/media-browsers')}
					class="link"
				>
					{m.storage_connectOne()}
				</a>
			</span>
		</div>
	{:else}
		{#each serverStatuses as server (server.serverId)}
			<div class="flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2.5">
				<span
					class="inline-block h-2 w-2 shrink-0 rounded-full {server.lastSyncStatus === 'completed'
						? 'bg-success'
						: server.lastSyncStatus === 'failed'
							? 'bg-error'
							: 'bg-warning'}"
				></span>
				<span class="font-medium text-base-content/80">{m.storage_statsSync()}</span>
				<span class="inline-flex items-center gap-1.5 text-base-content/70">
					<span class="badge badge-xs {getServerTypeBadgeClass(server.serverType)}"></span>
					{server.serverName}
				</span>
				<span class="badge badge-xs {getSyncStatusColor(server.lastSyncStatus, server.lastSyncAt)}">
					{server.lastSyncStatus ?? 'pending'}
				</span>
				<span class="text-xs text-base-content/60">
					{m.storage_itemsCount({ count: server.itemCount })}
				</span>
				<span class="ml-auto shrink-0 text-xs text-base-content/60">
					{formatTimestamp(server.lastSyncAt)}
				</span>
			</div>
		{/each}
	{/if}
</div>

<!-- PRIORITY INSIGHTS + HEALTH INSIGHTS -->
<div class="mt-4 grid gap-3 lg:grid-cols-4">
	<div class="min-w-0 lg:col-span-3">
		<h3 class="mb-2 text-sm font-semibold text-base-content/70">{m.storage_priorityInsights()}</h3>
		{#if priorityInsights.length === 0}
			<div
				class="flex items-center gap-2 rounded-lg border border-success/20 bg-success/5 p-3 text-sm text-base-content/60"
			>
				<CheckCircle class="h-4 w-4 shrink-0 text-success" />
				<span>{m.storage_allHealthy()}</span>
			</div>
		{:else}
			<!-- auto-fit: one or two insights share the row instead of each
			taking a third of it. -->
			<div class="grid grid-cols-[repeat(auto-fit,minmax(200px,1fr))] gap-3">
				{#each priorityInsights as insight, i (insight.id)}
					<button
						type="button"
						onclick={() => onOpenInsight?.(insight)}
						class="card min-w-0 bg-base-200 p-3 text-left transition-colors hover:bg-base-300/70"
					>
						<span class="text-[11px] font-semibold text-base-content/60">
							{PRIORITY_LABELS[i]}
						</span>
						<span class="mt-1 flex items-center gap-2">
							<span
								class="inline-block h-2 w-2 shrink-0 rounded-full {severityDot(insight.severity)}"
							></span>
							<span class="min-w-0 flex-1 truncate text-sm font-medium">
								{insightTitle(insight)}
							</span>
							{#if insight.itemCount > 1}
								<span class="shrink-0 text-xs text-base-content/60">{insight.itemCount}</span>
							{/if}
						</span>
						{#if insight.summary}
							<span class="mt-1 line-clamp-2 text-xs text-base-content/60">{insight.summary}</span>
						{/if}
					</button>
				{/each}
			</div>
		{/if}
	</div>
	<div class="min-w-0">
		<h3 class="mb-2 text-sm font-semibold text-base-content/70">{m.storage_healthInsights()}</h3>
		<a
			href={`${baseUrl}/insights`}
			class="card flex h-[calc(100%-1.75rem)] min-h-20 flex-col justify-center gap-1 bg-base-200 p-3 transition-colors hover:bg-base-300/70"
		>
			<span class="flex items-center gap-2">
				<ShieldCheck
					class="h-4 w-4 {healthStatus === 'success'
						? 'text-success'
						: healthStatus === 'warning'
							? 'text-warning'
							: 'text-error'}"
				/>
				<span class="text-lg font-bold">{healthLabel}</span>
			</span>
			<span class="text-xs text-base-content/60">
				{#if insights.length === 0}
					{m.storage_noIssues()}
				{:else}
					{m.storage_criticalCount({ count: criticalCount })} &middot; {m.storage_warningCount({
						count: warningCount
					})} &middot; {m.storage_infoCount({ count: infoCount })}
				{/if}
			</span>
		</a>
	</div>
</div>

<!-- DISK USAGE: one bar per disk, split by folder -->
<DiskUsage {storage} {rootFolderBreakdown} />

<!-- LIBRARIES + PLAYBACK (compact, same size) -->
<div class="mt-4 grid gap-3 sm:grid-cols-2">
	<StorageTile
		icon={LibraryIcon}
		iconClass="bg-secondary/10 text-secondary"
		label={m.nav_libraries()}
		value={String(libraryCount)}
		context={m.storage_itemsTracked({ count: totalItems })}
		href={`${baseUrl}/libraries`}
	/>
	<StorageTile
		icon={BarChart3}
		iconClass="bg-accent/10 text-accent"
		label={m.nav_playback()}
		value={mediaServerStats.totalPlays > 0
			? m.storage_totalPlays({ count: mediaServerStats.totalPlays })
			: serverStatuses.length === 0
				? m.storage_noMediaServer()
				: m.storage_noPlayDataShort()}
		context={mediaServerStats.uniqueItems > 0
			? m.storage_itemsTracked({ count: mediaServerStats.uniqueItems })
			: belowCutoffCount > 0
				? m.storage_belowCutoff({ count: belowCutoffCount })
				: m.storage_noQualityData()}
		href={`${baseUrl}/media`}
	/>
</div>

<!-- CHARTS: segments and legends link to the filtered Media Explorer -->
{#if chartSections.length > 0}
	<div class="mt-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
		{#each chartSections as section (section.title)}
			{const hrefs = $derived(segmentHrefs.get(section.title))}
			<div class="card min-w-0 bg-base-200 p-3">
				<div class="mb-2 flex items-center justify-between">
					<h3 class="text-xs font-semibold text-base-content/60">
						{section.title}
					</h3>
					<span class="text-xs text-base-content/60">{section.totalLabel}</span>
				</div>
				<BreakdownBar
					segments={section.segments}
					variant="thin"
					showLegend={true}
					valueFormatter={section.formatValues ? formatBytes : undefined}
					segmentHref={(segment) => hrefs?.get(segment.label) ?? null}
				/>
			</div>
		{/each}
	</div>
{/if}

<!-- MOST PLAYED: movies, TV shows and music side by side -->
{#snippet noPlays()}
	{#if serverStatuses.length === 0}
		<div class="flex flex-col items-center gap-1 px-4 py-6 text-center">
			<p class="text-sm text-base-content/60">{m.storage_noServer()}</p>
			<p class="text-xs text-base-content/60">
				{m.storage_playsFrom()}<a
					href={resolvePath('/settings/integrations/media-browsers')}
					class="link"
				>
					{m.storage_connectEnable()}
				</a>{m.storage_playsFromEnd()}
			</p>
		</div>
	{:else}
		<div class="flex flex-col items-center gap-1 px-4 py-6 text-center">
			<p class="text-sm text-base-content/60">{m.storage_noPlayData()}</p>
			<p class="text-xs text-base-content/60">
				{m.storage_noPlayDataHint()}
			</p>
		</div>
	{/if}
{/snippet}

{#if topMovies.length === 0 && topShows.length === 0 && mediaServerStats.music.tracks === 0}
	<!-- Nothing played yet: say it once instead of in three empty lists -->
	<div class="card mt-4 bg-base-200">{@render noPlays()}</div>
{:else}
	<div class="mt-4 grid gap-3 lg:grid-cols-3">
		<RankedList
			title={m.storage_mostPlayedMovies()}
			icon={Film}
			items={topMovies}
			detail={(item) => playsLabel(item.playCount)}
			aside={(item) => item.resolution ?? '?'}
			asideBadge
			empty={noPlays}
		/>
		<RankedList
			title={m.storage_mostPlayedShows()}
			icon={Tv}
			iconClass="text-secondary"
			items={topShows}
			detail={(item) => playsLabel(item.playCount)}
			aside={(item) => item.resolution ?? '?'}
			asideBadge
			empty={noPlays}
		/>
		<div class="card min-w-0 bg-base-200">
			<div class="flex items-center gap-2 border-b border-base-300 p-3">
				<EighthNotes class="h-4 w-4 text-accent" />
				<h3 class="text-sm font-semibold text-base-content/70">{m.nav_music()}</h3>
				{#if mediaServerStats.music.tracks > 0}
					<span class="ml-auto text-xs text-base-content/60">
						{m.storage_playsTracks({
							plays: mediaServerStats.music.plays,
							tracks: mediaServerStats.music.tracks
						})}
					</span>
				{/if}
			</div>
			{#if mediaServerStats.music.tracks === 0}
				<div class="px-4 py-6 text-center text-sm text-base-content/60">{m.storage_noMusic()}</div>
			{:else}
				<div class="space-y-3 p-3">
					<div>
						<p class="mb-1.5 text-[11px] font-semibold text-base-content/60">
							{m.music_topArtists()}
						</p>
						{#if mediaServerStats.music.topArtists.length === 0}
							<p class="text-xs text-base-content/60">{m.storage_noPlays()}</p>
						{:else}
							{#each mediaServerStats.music.topArtists as artist (artist.name)}
								<div class="flex items-center justify-between gap-2 py-0.5 text-sm">
									<span class="truncate">{artist.name}</span>
									<span class="shrink-0 text-xs text-base-content/60">{artist.plays}</span>
								</div>
							{/each}
						{/if}
					</div>
					<div>
						<p class="mb-1.5 text-[11px] font-semibold text-base-content/60">
							{m.music_topAlbums()}
						</p>
						{#if mediaServerStats.music.topAlbums.length === 0}
							<p class="text-xs text-base-content/60">{m.storage_noPlays()}</p>
						{:else}
							{#each mediaServerStats.music.topAlbums as album (`${album.artist}-${album.album}`)}
								<div class="flex items-center justify-between gap-2 py-0.5 text-sm">
									<div class="min-w-0">
										<div class="truncate">{album.album}</div>
										<div class="truncate text-[11px] text-base-content/60">
											{album.artist ?? m.common_unknown()} · {m.storage_tracksCount({
												count: album.tracks
											})}
										</div>
									</div>
									<span class="shrink-0 text-xs text-base-content/60">{album.plays}</span>
								</div>
							{/each}
						{/if}
					</div>
					{#if mediaServerStats.music.formatBreakdown.length > 0}
						<div class="flex flex-wrap items-center gap-1.5 border-t border-base-300 pt-2">
							<span class="text-[11px] text-base-content/60">{m.music_tierFormats()}</span>
							{#each mediaServerStats.music.formatBreakdown as format (format.label)}
								<span class="badge badge-ghost badge-xs">{format.label} · {format.count}</span>
							{/each}
						</div>
					{/if}
				</div>
			{/if}
		</div>
	</div>
{/if}

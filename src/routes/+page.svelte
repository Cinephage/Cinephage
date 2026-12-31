<script lang="ts">
	import * as m from '#lib/paraglide/messages.js';
	import { LayoutDashboard, Plus } from '@lucide/svelte';
	import { resolve } from '$app/paths';
	import { resolvePath } from '#lib/utils/routing.js';
	import { NotificationBell } from '#lib/components/requests/index.js';
	import type { UnifiedActivity } from '#lib/types/activity.js';
	import type {
		RecentlyAddedData,
		MissingAlbum,
		MissingEpisode,
		UpcomingItem,
		DashboardStats
	} from '#lib/types/dashboard.js';
	import { SceneBackdrop } from '#lib/components/scene/index.js';
	import { SetupResumeCard } from '#lib/components/setup/index.js';
	import { apiPut } from '#lib/api/client.js';
	import { toasts } from '#lib/stores/toast.svelte.js';
	import {
		defaultDashboardLayout,
		resolveDashboardLayout,
		type DashboardCard,
		type DashboardCardId
	} from '#lib/shared/dashboard-layout.js';
	import { createSSE } from '#lib/sse/index.js';
	import { layoutState, deriveMobileSseStatus } from '#lib/layout.svelte.js';
	import {
		AttentionPanel,
		DashboardLayout,
		DashboardStatsGrid,
		DownloadsPanel,
		needsSetup,
		QuickActions,
		RecentlyAddedMovies,
		RecentlyAddedSeries,
		RecentlyAddedMusic,
		MissingEpisodesList,
		MissingAlbumsList,
		ComingUpList,
		RecentHistorySidebar,
		LatestAddition,
		latestAddition,
		DashboardEmptyState
	} from '#lib/components/dashboard/index.js';

	let { data } = $props();

	type DashboardSSEEvents = {
		'dashboard:stats': DashboardStats;
		'dashboard:recentlyAdded': RecentlyAddedData;
		'dashboard:missingEpisodes': MissingEpisode[];
		'dashboard:missingAlbums': MissingAlbum[];
		'dashboard:recentActivity': UnifiedActivity[];
		'dashboard:upcoming': UpcomingItem[];
	};

	let recentlyAddedResolved = $state<RecentlyAddedData>({ movies: [], series: [], albums: [] });
	let missingEpisodesResolved = $state<MissingEpisode[]>([]);
	let missingAlbumsResolved = $state<MissingAlbum[]>([]);
	let recentActivityResolved = $state<UnifiedActivity[]>([]);
	let upcomingResolved = $state<UpcomingItem[]>([]);
	let isRecentlyAddedLoading = $state(true);
	let isMissingEpisodesLoading = $state(true);
	let isActivityLoading = $state(true);
	let isUpcomingLoading = $state(true);

	let statsState = $state<typeof data.stats | null>(null);
	let recentActivityState = $state<UnifiedActivity[] | null>(null);
	let recentlyAddedState = $state<typeof recentlyAddedResolved | null>(null);
	let missingEpisodesState = $state<typeof missingEpisodesResolved | null>(null);
	let missingAlbumsState = $state<typeof missingAlbumsResolved | null>(null);
	let upcomingState = $state<UpcomingItem[] | null>(null);

	const stats = $derived(statsState ?? data.stats);
	const recentActivity = $derived(recentActivityState ?? recentActivityResolved);
	const recentlyAdded = $derived(recentlyAddedState ?? recentlyAddedResolved);
	const missingEpisodes = $derived(missingEpisodesState ?? missingEpisodesResolved);
	const missingAlbums = $derived(missingAlbumsState ?? missingAlbumsResolved);
	const upcoming = $derived(upcomingState ?? upcomingResolved);

	const hasLibraryContent = $derived(
		stats.movies.total > 0 || stats.series.total > 0 || stats.albums.total > 0
	);
	const inSetup = $derived(needsSetup(stats.config, hasLibraryContent));

	const nothingAdded = $derived(
		!isRecentlyAddedLoading &&
			recentlyAdded.movies.length === 0 &&
			recentlyAdded.series.length === 0 &&
			recentlyAdded.albums.length === 0
	);

	const latest = $derived(latestAddition(recentlyAdded));
	const isLatestLoading = $derived(isRecentlyAddedLoading && hasLibraryContent);

	const emptyCards = $derived.by(() => {
		const checks: [DashboardCardId, boolean][] = [
			['latest', !isLatestLoading && !latest],
			// Shows the way to the first title when the whole library is empty.
			['recentMovies', !isRecentlyAddedLoading && !nothingAdded && !recentlyAdded.movies.length],
			['recentSeries', !isRecentlyAddedLoading && !recentlyAdded.series.length],
			['recentMusic', !isRecentlyAddedLoading && !recentlyAdded.albums.length],
			['missingEpisodes', !isMissingEpisodesLoading && !missingEpisodes.length],
			['missingAlbums', !isMissingEpisodesLoading && !missingAlbums.length],
			['comingUp', !isUpcomingLoading && !upcoming.length]
		];
		return checks.filter(([, empty]) => empty).map(([id]) => id);
	});

	/** The layout being arranged; null when the page only shows the saved one. */
	let draft = $state.raw<DashboardCard[] | null>(null);
	let savedLayout = $derived(resolveDashboardLayout(data.layout));
	let savingLayout = $state(false);

	/** At the top of the page, the picture of the latest title is behind the whole page. */
	const latestLeads = $derived.by(() => {
		const first = savedLayout.find(({ id, pinned }) => pinned && !emptyCards.includes(id));
		return !draft && first?.id === 'latest' && first.width === 'full';
	});

	async function saveLayout() {
		if (!draft) return;
		savingLayout = true;
		try {
			// An untouched default is stored as "no layout", so a later default still reaches it.
			const isDefault = JSON.stringify(draft) === JSON.stringify(defaultDashboardLayout());
			await apiPut('/api/user/preferences/dashboard', { value: isDefault ? [] : draft });
			savedLayout = draft;
			draft = null;
		} catch {
			toasts.error(m.common_failedToSave());
		} finally {
			savingLayout = false;
		}
	}

	$effect(() => {
		if (data.recentlyAdded instanceof Promise) {
			data.recentlyAdded
				.then((result: RecentlyAddedData) => {
					recentlyAddedResolved = result;
					isRecentlyAddedLoading = false;
				})
				.catch(() => {
					isRecentlyAddedLoading = false;
				});
		} else {
			recentlyAddedResolved = data.recentlyAdded;
			isRecentlyAddedLoading = false;
		}

		if (data.missingAlbums instanceof Promise) {
			data.missingAlbums
				.then((result: MissingAlbum[]) => {
					missingAlbumsResolved = result;
				})
				.catch(() => {});
		} else {
			missingAlbumsResolved = data.missingAlbums;
		}

		if (data.missingEpisodes instanceof Promise) {
			data.missingEpisodes
				.then((result: MissingEpisode[]) => {
					missingEpisodesResolved = result;
					isMissingEpisodesLoading = false;
				})
				.catch(() => {
					isMissingEpisodesLoading = false;
				});
		} else {
			missingEpisodesResolved = data.missingEpisodes;
			isMissingEpisodesLoading = false;
		}

		if (data.recentActivity instanceof Promise) {
			data.recentActivity
				.then((result: UnifiedActivity[]) => {
					recentActivityResolved = result;
					isActivityLoading = false;
				})
				.catch(() => {
					isActivityLoading = false;
				});
		} else {
			recentActivityResolved = data.recentActivity;
			isActivityLoading = false;
		}

		if (data.upcoming instanceof Promise) {
			data.upcoming
				.then((result: UpcomingItem[]) => {
					upcomingResolved = result;
					isUpcomingLoading = false;
				})
				.catch(() => {
					isUpcomingLoading = false;
				});
		} else {
			upcomingResolved = data.upcoming;
			isUpcomingLoading = false;
		}
	});

	$effect(() => {
		statsState = data.stats;
	});

	const sse = createSSE<DashboardSSEEvents>(resolvePath('/api/dashboard/stream'), {
		'dashboard:stats': (newStats) => {
			statsState = newStats;
		},
		'dashboard:recentlyAdded': (newRecentlyAdded) => {
			recentlyAddedState = newRecentlyAdded;
		},
		'dashboard:missingEpisodes': (newMissingEpisodes) => {
			missingEpisodesState = newMissingEpisodes;
		},
		'dashboard:missingAlbums': (newMissingAlbums) => {
			missingAlbumsState = newMissingAlbums;
		},
		'dashboard:recentActivity': (newRecentActivity) => {
			recentActivityState = newRecentActivity;
		},
		'dashboard:upcoming': (newUpcoming) => {
			upcomingState = newUpcoming;
		}
	});

	$effect(() => {
		layoutState.setMobileSseStatus(deriveMobileSseStatus(sse));
		return () => {
			layoutState.clearMobileSseStatus();
		};
	});
</script>

<svelte:head>
	<title>{m.dashboard_pageTitle()}</title>
</svelte:head>

{#if latest && latestLeads}
	<SceneBackdrop path={latest.backdropPath} variant="home" class="max-md:hidden" />
{/if}

<div class="relative space-y-6">
	<div class="relative flex flex-wrap items-center justify-between gap-x-6 gap-y-3">
		<div>
			<h1 class="text-2xl font-bold">{m.dashboard_title()}</h1>
			<p class="mt-1 text-sm text-base-content/70">{m.dashboard_subtitle()}</p>
		</div>
		<div class="flex items-center gap-2 max-sm:w-full">
			{#if inSetup}
				<a href={resolve('discover')} class="btn gap-2 btn-primary btn-sm">
					<Plus class="h-4 w-4" />{m.dashboard_addContent()}
				</a>
			{:else}
				<QuickActions config={stats.config} {hasLibraryContent} />
			{/if}
			<button
				type="button"
				class="btn gap-1 btn-ghost btn-sm max-sm:absolute max-sm:top-0 max-sm:right-0 sm:gap-2"
				disabled={draft !== null}
				onclick={() => (draft = savedLayout)}
			>
				<LayoutDashboard class="h-4 w-4" />
				{m.dashboard_customize_start()}
			</button>
			<!-- Desktop only: mobile already has a bell inline in its own app-bar
			     header (see root +layout.svelte). -->
			<div class="hidden items-center lg:flex">
				<div class="mx-1 h-7 w-px bg-base-content/15"></div>
				<NotificationBell />
			</div>
		</div>
	</div>

	{#if data.setupPending}
		<SetupResumeCard />
	{/if}

	{#if inSetup}
		<QuickActions config={stats.config} {hasLibraryContent} />
	{/if}

	{#if draft}
		<div
			class="sticky top-16 z-20 flex flex-wrap items-center justify-between gap-3 rounded-box bg-base-300 px-4 py-3 shadow-md lg:top-2"
		>
			<p class="min-w-0 flex-1 basis-60 text-sm">{m.dashboard_customize_help()}</p>
			<div class="flex gap-2">
				<button
					type="button"
					class="btn btn-ghost btn-sm"
					onclick={() => (draft = defaultDashboardLayout())}
				>
					{m.action_reset()}
				</button>
				<button type="button" class="btn btn-sm" onclick={() => (draft = null)}>
					{m.action_cancel()}
				</button>
				<button
					type="button"
					class="btn btn-primary btn-sm"
					disabled={savingLayout}
					onclick={saveLayout}
				>
					{m.library_movies_done()}
				</button>
			</div>
		</div>
	{/if}

	<DashboardLayout
		bind:cards={() => draft ?? savedLayout, (cards) => (draft = cards)}
		editing={draft !== null}
		empty={emptyCards}
	>
		{#snippet card(id)}
			{#if id === 'latest'}
				<LatestAddition title={latest} isLoading={isLatestLoading} bleed={latestLeads} />
			{:else if id === 'attention'}
				<AttentionPanel {stats} />
			{:else if id === 'downloads'}
				<DownloadsPanel {stats} />
			{:else if id === 'inventory'}
				<DashboardStatsGrid {stats} />
			{:else if id === 'recentMovies'}
				{#if nothingAdded}
					<DashboardEmptyState />
				{:else}
					<RecentlyAddedMovies movies={recentlyAdded.movies} isLoading={isRecentlyAddedLoading} />
				{/if}
			{:else if id === 'recentSeries'}
				<RecentlyAddedSeries series={recentlyAdded.series} isLoading={isRecentlyAddedLoading} />
			{:else if id === 'recentMusic'}
				<RecentlyAddedMusic albums={recentlyAdded.albums} isLoading={isRecentlyAddedLoading} />
			{:else if id === 'missingEpisodes'}
				<MissingEpisodesList episodes={missingEpisodes} isLoading={isMissingEpisodesLoading} />
			{:else if id === 'missingAlbums'}
				<MissingAlbumsList albums={missingAlbums} isLoading={isMissingEpisodesLoading} />
			{:else if id === 'comingUp'}
				<ComingUpList items={upcoming} isLoading={isUpcomingLoading} />
			{:else}
				<RecentHistorySidebar activities={recentActivity} isLoading={isActivityLoading} />
			{/if}
		{/snippet}
	</DashboardLayout>
</div>

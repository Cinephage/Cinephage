<script lang="ts">
	import * as m from '#lib/paraglide/messages.js';
	import { Clapperboard, Tv, EighthNotes, HardDrive } from '@lucide/svelte';
	import { resolve } from '$app/paths';
	import { formatBytes } from '#lib/utils/format.js';
	import type { DashboardStats } from '#lib/types/dashboard.js';

	interface Props {
		stats: DashboardStats;
	}

	let { stats }: Props = $props();

	const counts = (...parts: [number, (inputs: { count: number }) => string][]) =>
		parts
			.filter(([count], index) => index === 0 || count > 0)
			.map(([count, label]) => label({ count }))
			.join(' · ');

	const kinds = $derived([
		{
			href: resolve('library/movies'),
			icon: Clapperboard,
			tone: 'text-primary',
			bar: 'progress-primary',
			total: stats.movies.total,
			label: m.dashboard_stats_movies(),
			detail: counts(
				[stats.movies.withFile, m.dashboard_stats_filesCount],
				[stats.movies.missing, m.dashboard_stats_missingCount],
				[stats.movies.inCinemas, m.dashboard_stats_inTheatersCount],
				[stats.movies.unreleased, m.dashboard_stats_unreleasedCount],
				[stats.movies.unmonitoredMissing, m.dashboard_stats_ignoredCount]
			),
			done: stats.movies.withFile,
			max: stats.movies.total
		},
		{
			href: resolve('library/tv'),
			icon: Tv,
			tone: 'text-secondary',
			bar: 'progress-secondary',
			total: stats.series.total,
			label: m.dashboard_stats_tvShows(),
			detail: counts(
				[stats.episodes.withFile, m.dashboard_stats_filesCount],
				[stats.episodes.missing, m.dashboard_stats_missingCount],
				[stats.episodes.unaired, m.dashboard_stats_unairedCount],
				[stats.episodes.unmonitoredMissing, m.dashboard_stats_ignoredCount]
			),
			done: stats.episodes.withFile,
			max: stats.episodes.total
		},
		{
			href: resolve('library/music'),
			icon: EighthNotes,
			tone: 'text-accent',
			bar: 'progress-accent',
			total: stats.albums.total,
			label: m.music_tabAlbums(),
			detail: counts(
				[stats.tracks.withFile, m.dashboard_stats_filesCount],
				[stats.tracks.missing, m.dashboard_stats_missingCount],
				[stats.tracks.unmonitoredMissing, m.dashboard_stats_ignoredCount]
			),
			done: stats.tracks.withFile,
			max: stats.tracks.total
		}
	]);

	const capacity = $derived(stats.storage.totalBytes + stats.storage.freeBytes);
	const storageParts = $derived(
		[
			{ label: m.nav_movies(), bytes: stats.storage.movieBytes, color: 'bg-primary' },
			{ label: m.nav_tvShows(), bytes: stats.storage.tvBytes, color: 'bg-secondary' },
			{ label: m.nav_music(), bytes: stats.storage.musicBytes, color: 'bg-accent' }
		].filter((part) => part.bytes > 0)
	);
</script>

<!-- The 1px gap over the lighter background draws the separators, however the cells wrap. -->
<div class="@container">
	<div
		class="grid grid-cols-2 gap-px overflow-hidden rounded-box bg-base-content/10 @5xl:grid-cols-4"
	>
		{#each kinds as kind (kind.href)}
			<a
				href={kind.href}
				class="flex min-w-0 flex-col bg-base-200 px-4 py-3 transition-colors hover:bg-base-300 @xl:px-5 @xl:py-4"
			>
				<span class="flex flex-wrap items-center gap-x-2">
					<kind.icon class="h-5 w-5 shrink-0 {kind.tone}" />
					<span class="text-xl font-bold tabular-nums">{kind.total}</span>
					<span class="text-sm text-base-content/70">{kind.label}</span>
				</span>
				<span class="mt-1.5 mb-3 text-sm text-base-content/70">{kind.detail}</span>
				<progress
					class="progress mt-auto h-1.5 {kind.bar}"
					value={kind.done}
					max={kind.max || 1}
					aria-hidden="true"
				></progress>
			</a>
		{/each}

		<a
			href={resolve('settings/monitoring/status')}
			class="flex min-w-0 flex-col bg-base-200 px-4 py-3 transition-colors hover:bg-base-300 @xl:px-5 @xl:py-4"
		>
			<span class="flex flex-wrap items-center gap-x-2">
				<HardDrive class="h-5 w-5 shrink-0 text-base-content/70" />
				<span class="text-xl font-bold whitespace-nowrap tabular-nums">
					{formatBytes(stats.storage.totalBytes)}
				</span>
				<span class="text-sm text-base-content/70">{m.dashboard_stats_storage()}</span>
			</span>
			<span class="mt-1.5 mb-3 flex flex-wrap gap-x-2.5 gap-y-0.5 text-xs text-base-content/70">
				{#each storageParts as part (part.label)}
					<span class="flex items-center gap-1.5 whitespace-nowrap">
						<span class="h-2 w-2 rounded-xs {part.color}"></span>
						{part.label}
						{formatBytes(part.bytes)}
					</span>
				{:else}
					<span>{m.dashboard_stats_noFilesOnDisk()}</span>
				{/each}
				{#if stats.storage.freeBytes > 0}
					<span class="whitespace-nowrap">
						{m.dashboard_stats_freeSpace({ size: formatBytes(stats.storage.freeBytes) })}
					</span>
				{/if}
			</span>
			<span
				class="mt-auto flex h-1.5 gap-0.5 overflow-hidden rounded-full bg-base-content/20"
				aria-hidden="true"
			>
				{#each storageParts as part (part.label)}
					<span
						class="min-w-1 rounded-full {part.color}"
						style:width="{(part.bytes / capacity) * 100}%"
					></span>
				{/each}
			</span>
		</a>
	</div>
</div>

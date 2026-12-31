<script lang="ts">
	/**
	 * "Your list" proof of concept: songs, artists and albums the signed-in
	 * user does not own, each with the reason and score behind the pick.
	 *
	 * Copy is inline English on purpose while this is a proof of concept; move
	 * the strings into messages/en.json before this page ships.
	 */
	import { invalidateAll } from '$app/navigation';
	import { SvelteSet } from 'svelte/reactivity';
	import { ChevronLeft, LoaderCircle, Plus, Sparkles } from '@lucide/svelte';
	import * as m from '#lib/paraglide/messages.js';
	import { releaseGroupCoverUrl } from '#lib/music/cover-art.js';
	import { withBase } from '#lib/paths.js';
	import type { PageData } from './$types.js';

	let { data }: { data: PageData } = $props();

	type Pick = {
		kind: 'song' | 'album';
		releaseGroupMbid: string;
		title: string;
		artistName: string;
		trackTitle?: string;
	};
	type Outcome = {
		kind: 'song' | 'album';
		title: string;
		artistName: string;
		added: boolean;
		acquisition: 'stream' | 'download' | 'none';
		release: string | null;
		error: string | null;
	};

	let busy = $state(false);
	let outcomes = $state<Outcome[] | null>(null);
	let requestError = $state<string | null>(null);
	const brokenCovers = new SvelteSet<string>();

	const isAdmin = $derived(data.user?.role === 'admin');
	const preview = $derived(data.preview);

	async function runPicks(picks: Pick[]) {
		if (busy || picks.length === 0) return;
		busy = true;
		requestError = null;
		try {
			const response = await fetch(withBase('/api/music/your-list/apply'), {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ picks })
			});
			const body = await response.json().catch(() => null);
			if (!response.ok) {
				requestError =
					body?.details?.[0]?.message ?? body?.error ?? 'The list could not be applied';
				return;
			}
			outcomes = body.outcomes;
			await invalidateAll();
		} catch (failure) {
			requestError = failure instanceof Error ? failure.message : 'The list could not be applied';
		} finally {
			busy = false;
		}
	}

	function addSong(song: PageData['preview']['songs'][number]) {
		void runPicks([
			{
				kind: 'song',
				releaseGroupMbid: song.releaseGroupMbid,
				title: song.title,
				artistName: song.artistName,
				trackTitle: song.title
			}
		]);
	}

	function addAlbum(album: PageData['preview']['albums'][number]) {
		void runPicks([
			{
				kind: 'album',
				releaseGroupMbid: album.releaseGroupMbid,
				title: album.title,
				artistName: album.artistName
			}
		]);
	}

	function songCover(song: PageData['preview']['songs'][number]): string {
		return releaseGroupCoverUrl(song.releaseGroupMbid, 250);
	}

	function autoAddTop() {
		const picks: Pick[] = preview.songs.slice(0, 2).map((song) => ({
			kind: 'song',
			releaseGroupMbid: song.releaseGroupMbid,
			title: song.title,
			artistName: song.artistName,
			trackTitle: song.title
		}));
		const album = preview.albums[0];
		if (album) {
			picks.push({
				kind: 'album',
				releaseGroupMbid: album.releaseGroupMbid,
				title: album.title,
				artistName: album.artistName
			});
		}
		void runPicks(picks.slice(0, 3));
	}
</script>

<svelte:head><title>{m.music_yourList()} · Cinephage</title></svelte:head>

<div class="min-h-screen bg-base-100 pb-24">
	<header class="border-b border-base-300 bg-base-200/40 px-3 py-4 sm:px-6">
		<div class="flex flex-wrap items-start justify-between gap-3">
			<div class="min-w-0">
				<a class="link text-xs link-hover opacity-70" href={withBase('/library/music')}>
					<ChevronLeft class="mr-0.5 inline h-3 w-3" />{m.nav_music()}
				</a>
				<div class="mt-1 flex flex-wrap items-center gap-2">
					<h1 class="text-2xl font-bold">{m.music_yourList()}</h1>
					<span class="badge badge-ghost badge-sm">Proof of concept</span>
				</div>
				<p class="mt-1 max-w-3xl text-sm opacity-70">
					Built from {preview.stats.creditedSessions} credited plays: songs, artists and albums you do
					not own yet. Nothing is added until you press Add.
				</p>
			</div>
			<div class="flex items-center gap-2">
				{#if busy}
					<LoaderCircle class="h-4 w-4 animate-spin opacity-70" />
				{/if}
				{#if isAdmin}
					<button
						class="btn btn-primary btn-sm"
						disabled={busy || (preview.songs.length === 0 && preview.albums.length === 0)}
						onclick={autoAddTop}
					>
						<Sparkles class="h-4 w-4" />Auto-add top picks
					</button>
				{/if}
			</div>
		</div>
	</header>

	<main class="space-y-8 px-3 py-6 sm:px-6">
		{#if preview.coldStart}
			<div class="alert text-sm alert-warning">
				No credited plays yet. A play counts once it passes half the track or four minutes, and 95%
				marks it finished. Play a few songs in the player, then come back.
			</div>
		{/if}

		<section class="grid gap-3 lg:grid-cols-3">
			<div class="rounded-box border border-base-300 bg-base-200/40 p-4">
				<h2 class="text-xs font-semibold tracking-wide uppercase opacity-60">
					Top artists (credited sessions)
				</h2>
				<ul class="mt-3 space-y-1 text-sm">
					{#each preview.stats.topArtists as artist (artist.name)}
						<li class="flex items-baseline justify-between gap-3">
							<span class="truncate font-medium">{artist.name}</span>
							<span class="shrink-0 text-xs opacity-70">
								{artist.creditedSessions} sessions · {artist.completedTracks} finished
							</span>
						</li>
					{:else}
						<li class="opacity-70">No credited plays yet.</li>
					{/each}
				</ul>
			</div>

			<div class="rounded-box border border-base-300 bg-base-200/40 p-4">
				<h2 class="text-xs font-semibold tracking-wide uppercase opacity-60">Top tracks</h2>
				<ul class="mt-3 space-y-1 text-sm">
					{#each preview.stats.topTracks as track (track.title + track.artistName)}
						<li class="flex items-baseline justify-between gap-3">
							<span class="min-w-0">
								<span class="font-medium">{track.title}</span>
								<span class="opacity-60"> · {track.artistName}</span>
							</span>
							<span class="shrink-0 text-xs opacity-70">
								{track.creditedSessions}x · {track.confidence}
							</span>
						</li>
					{:else}
						<li class="opacity-70">No credited plays yet.</li>
					{/each}
				</ul>
			</div>

			<div class="rounded-box border border-base-300 bg-base-200/40 p-4">
				<h2 class="text-xs font-semibold tracking-wide uppercase opacity-60">Genres</h2>
				{#if preview.stats.genres.length > 0}
					<div class="mt-3 flex flex-wrap gap-1.5">
						{#each preview.stats.genres as genre (genre.name)}
							<span class="badge badge-ghost badge-sm">
								{genre.name} · {Math.round(genre.share * 100)}%
							</span>
						{/each}
					</div>
					<p class="mt-3 text-xs opacity-60">
						Genre coverage {Math.round(preview.stats.genreCoverage * 100)}% of credited plays.
					</p>
				{:else}
					<p class="mt-3 text-sm opacity-70">No genre tags on these artists or albums yet.</p>
				{/if}
				<p class="mt-2 text-xs opacity-60">
					{preview.stats.totalRows} play rows · {preview.stats.ignoredRows} below the credit bar and ignored.
				</p>
			</div>
		</section>

		{#if requestError}
			<div class="alert text-sm alert-error">{requestError}</div>
		{/if}

		{#if outcomes}
			<section class="rounded-box border border-base-300 bg-base-200/40 p-4">
				<h2 class="text-xs font-semibold tracking-wide uppercase opacity-60">Last auto-add run</h2>
				<ul class="mt-3 space-y-2 text-sm">
					{#each outcomes as outcome, index (index)}
						<li class="flex flex-wrap items-center gap-2">
							{#if !outcome.added && outcome.error}
								<span class="badge badge-sm badge-error">not added</span>
							{:else if outcome.acquisition === 'stream'}
								<span class="badge badge-sm badge-success">stream matched</span>
							{:else if outcome.acquisition === 'download'}
								<span class="badge badge-sm badge-info">download queued</span>
							{:else}
								<span class="badge badge-sm badge-warning">added, no source</span>
							{/if}
							<span class="font-medium">
								{outcome.kind === 'song' ? 'Song' : 'Album'}: {outcome.title}
							</span>
							<span class="opacity-70">by {outcome.artistName}</span>
							{#if outcome.release}
								<span class="text-xs opacity-60">· {outcome.release}</span>
							{/if}
							{#if outcome.error}
								<span class="text-xs text-error">· {outcome.error}</span>
							{/if}
						</li>
					{/each}
				</ul>
			</section>
		{/if}

		{#if !preview.coldStart}
			<section>
				<div class="mb-3 flex flex-wrap items-baseline justify-between gap-2">
					<div>
						<h2 class="text-lg font-semibold">Songs for you</h2>
						<p class="text-sm opacity-70">
							Songs you do not own, from what you played (ListenBrainz co-listening). A song is
							wanted as a song: only that track is monitored.
						</p>
					</div>
					<span class="text-xs opacity-60">{preview.songs.length} picks</span>
				</div>
				<div class="grid gap-3 sm:grid-cols-2 xl:grid-cols-3 2xl:grid-cols-4">
					{#each preview.songs as song (song.recordingMbid)}
						<article class="flex gap-3 rounded-box border border-base-300 bg-base-200/40 p-3">
							{#if !brokenCovers.has(songCover(song))}
								<img
									src={withBase(songCover(song))}
									alt=""
									loading="lazy"
									class="h-16 w-16 shrink-0 rounded-md object-cover"
									onerror={() => brokenCovers.add(songCover(song))}
								/>
							{:else}
								<div
									class="flex h-16 w-16 shrink-0 items-center justify-center rounded-md bg-base-300 text-lg opacity-40"
								>
									♪
								</div>
							{/if}
							<div class="min-w-0 flex-1">
								<div class="flex items-start justify-between gap-2">
									<div class="min-w-0">
										<h3 class="truncate font-medium" title={song.title}>{song.title}</h3>
										<p class="truncate text-sm opacity-70">
											{song.artistName}{#if song.year}<span> · {song.year}</span>{/if}
										</p>
									</div>
									<span class="badge shrink-0 badge-ghost badge-sm" title="score">
										{song.score.toFixed(2)}
									</span>
								</div>
								<p class="mt-1 text-xs opacity-60">{song.reason}</p>
								{#if isAdmin}
									<div class="mt-2 flex justify-end">
										<button
											class="btn btn-ghost btn-xs"
											disabled={busy}
											onclick={() => addSong(song)}
										>
											<Plus class="h-3 w-3" />Add song
										</button>
									</div>
								{/if}
							</div>
						</article>
					{:else}
						<p class="text-sm opacity-70">No unowned songs found from these plays yet.</p>
					{/each}
				</div>
			</section>

			<section>
				<div class="mb-3 flex flex-wrap items-baseline justify-between gap-2">
					<div>
						<h2 class="text-lg font-semibold">Artists for you</h2>
						<p class="text-sm opacity-70">
							Artists you do not own, next to the ones you actually play (ListenBrainz Labs). A
							follow would mean a starter, not a discography.
						</p>
					</div>
					<span class="text-xs opacity-60">{preview.artists.length} picks</span>
				</div>
				<div class="grid gap-3 sm:grid-cols-2 xl:grid-cols-3 2xl:grid-cols-4">
					{#each preview.artists as artist (artist.mbid)}
						<article class="rounded-box border border-base-300 bg-base-200/40 p-3">
							<div class="flex items-start justify-between gap-2">
								<h3 class="truncate font-medium" title={artist.name}>{artist.name}</h3>
								<span class="badge shrink-0 badge-ghost badge-sm" title="score">
									{artist.score.toFixed(2)}
								</span>
							</div>
							<p class="mt-1 text-xs opacity-60">{artist.reason}</p>
						</article>
					{:else}
						<p class="text-sm opacity-70">No similar artists found outside the library yet.</p>
					{/each}
				</div>
			</section>

			<section>
				<div class="mb-3 flex flex-wrap items-baseline justify-between gap-2">
					<div>
						<h2 class="text-lg font-semibold">Albums for you</h2>
						<p class="text-sm opacity-70">
							Unowned studio albums by your artists (ranked by ListenBrainz listens), plus the
							release behind a picked song.
						</p>
					</div>
					<span class="text-xs opacity-60">{preview.albums.length} picks</span>
				</div>
				<div class="grid gap-3 sm:grid-cols-2 xl:grid-cols-3 2xl:grid-cols-4">
					{#each preview.albums as album (album.releaseGroupMbid)}
						<article class="flex gap-3 rounded-box border border-base-300 bg-base-200/40 p-3">
							{#if !brokenCovers.has(album.coverUrl)}
								<img
									src={withBase(album.coverUrl)}
									alt=""
									loading="lazy"
									class="h-16 w-16 shrink-0 rounded-md object-cover"
									onerror={() => brokenCovers.add(album.coverUrl)}
								/>
							{:else}
								<div
									class="flex h-16 w-16 shrink-0 items-center justify-center rounded-md bg-base-300 text-lg opacity-40"
								>
									♪
								</div>
							{/if}
							<div class="min-w-0 flex-1">
								<div class="flex items-start justify-between gap-2">
									<div class="min-w-0">
										<h3 class="truncate font-medium" title={album.title}>{album.title}</h3>
										<p class="truncate text-sm opacity-70">
											{album.artistName}{#if album.year}<span> · {album.year}</span>{/if}
										</p>
									</div>
									<span class="badge shrink-0 badge-ghost badge-sm" title="score">
										{album.score.toFixed(2)}
									</span>
								</div>
								<p class="mt-1 text-xs opacity-60">{album.reason}</p>
								{#if isAdmin}
									<div class="mt-2 flex justify-end">
										<button
											class="btn btn-ghost btn-xs"
											disabled={busy}
											onclick={() => addAlbum(album)}
										>
											<Plus class="h-3 w-3" />Add album
										</button>
									</div>
								{/if}
							</div>
						</article>
					{:else}
						<p class="text-sm opacity-70">No unowned albums found yet.</p>
					{/each}
				</div>
			</section>
		{/if}

		{#if !isAdmin && !preview.coldStart}
			<p class="text-xs opacity-60">
				Adding to the shared library needs an admin account; viewers can read the list only.
			</p>
		{/if}

		{#if preview.notes.length > 0}
			<section class="rounded-box border border-base-300 bg-base-200/40 p-4 text-xs opacity-70">
				<h2 class="text-xs font-semibold tracking-wide uppercase opacity-60">Sources this run</h2>
				<ul class="mt-2 list-disc space-y-0.5 pl-4">
					{#each preview.notes as note, index (index)}
						<li>{note}</li>
					{/each}
				</ul>
			</section>
		{/if}

		<p class="text-xs opacity-50">
			Proof of concept. Suggestions come from ListenBrainz Labs (similar recordings and artists),
			ListenBrainz metadata and play counts, and the local MusicBrainz catalogue cache. Scores are
			0..1; the formula is in personal-list.ts.
		</p>
	</main>
</div>

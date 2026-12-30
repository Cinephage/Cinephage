<script lang="ts">
	import TitleScene from '#lib/components/scene/TitleScene.svelte';
	import { page } from '$app/state';
	import { withBase } from '#lib/paths.js';
	import { resolvePath } from '#lib/utils/routing.js';
	import { refreshAll, goto } from '$app/navigation';
	import type { PageData } from './$types.js';
	import { FileEdit, Search, X } from '@lucide/svelte';
	import RenamePreviewModal from '#lib/components/library/RenamePreviewModal.svelte';
	import * as m from '#lib/paraglide/messages.js';
	import ArtistHero from '#lib/components/music/ArtistHero.svelte';
	import AlbumAccordion from '#lib/components/music/AlbumAccordion.svelte';
	import TrackTable from '#lib/components/music/TrackTable.svelte';
	import MusicSearchModal from '#lib/components/music/MusicSearchModal.svelte';
	import ArtistReleasesModal from '#lib/components/music/ArtistReleasesModal.svelte';
	import MusicMatchModal from '#lib/components/music/MusicMatchModal.svelte';
	import type { AlbumWithTracks } from '#lib/components/music/music-card.js';
	import { toasts } from '#lib/stores/toast.svelte.js';
	import { SvelteMap, SvelteSet } from 'svelte/reactivity';
	import {
		DeleteConfirmationModal,
		ModalWrapper,
		ModalHeader,
		ModalFooter,
		SectionHeader
	} from '#lib/components/ui/modal/index.js';
	import Panel from '#lib/components/ui/Panel.svelte';
	import FactRow from '#lib/components/ui/FactRow.svelte';
	import MusicLocationFields from '#lib/components/music/MusicLocationFields.svelte';
	import { getLibraryDetailBackHref } from '#lib/utils/libraryReturnNavigation.js';

	let { data }: { data: PageData } = $props();
	// Viewers browse; managing the library is admin-only, as for movies and TV.
	const isAdminUser = $derived(data.user?.role === 'admin');
	// Set when this page was opened from an artist or album page
	const backTo = $derived(page.state.backTo);
	const backLabel = $derived(
		backTo === 'artist'
			? m.music_artistLabel()
			: backTo === 'album'
				? m.music_albumLabel()
				: (data.back.name ?? m.nav_music())
	);
	function goBack(event: MouseEvent) {
		event.preventDefault();
		window.history.back();
	}
	// Artists store no path; it is their root folder plus the folder their albums share.
	const artistPath = $derived.by(() => {
		const root = data.rootFolders.find((folder) => folder.id === data.location.rootFolderId);
		return root && data.location.folderName ? `${root.path}/${data.location.folderName}` : null;
	});

	// The exact filtered/tabbed list URL the user left, not a hardcoded
	// `/library/music` - the same pattern movies/TV detail pages use.
	const musicBackHref = $derived(getLibraryDetailBackHref('music', '/library/music'));

	const artist = $derived(data.artist);
	const albums = $derived<AlbumWithTracks[]>(
		[...data.albums].sort(
			(a, b) => (a.year ?? 9999) - (b.year ?? 9999) || a.title.localeCompare(b.title)
		)
	);
	const coverAlbum = $derived(albums.find((album) => album.hasCover) ?? null);
	let releasesOpen = $state(false);
	let refreshing = $state(false);
	let matchOpen = $state(false);
	let renameOpen = $state(false);

	/**
	 * Discography grouped the way a series page groups seasons: the primary type
	 * is the section (Albums, EPs, Singles…), and the section order is stable so
	 * the page does not reshuffle as albums are added.
	 */
	const TYPE_ORDER = ['Album', 'EP', 'Single', 'Broadcast', 'Other'];
	const groupLabel = (type: string): string =>
		type === 'Album'
			? m.music_tabAlbums()
			: type === 'EP'
				? m.music_groupEps()
				: type === 'Single'
					? m.music_groupSingles()
					: type;

	let filter = $state('');
	let searchingDiscography = $state(false);
	let searchProgress = $state<{ done: number; total: number } | null>(null);
	let openAlbumId = $state<string | null>(null);

	const needles = $derived(filter.trim().toLowerCase().split(/\s+/).filter(Boolean));

	function matches(text: string): boolean {
		if (needles.length === 0) return true;
		const haystack = text.toLowerCase();
		return needles.every((needle) => haystack.includes(needle));
	}

	const visibleAlbums = $derived(
		albums.filter((album) =>
			matches(`${album.title} ${album.primaryType ?? ''} ${album.year ?? ''}`)
		)
	);

	/**
	 * The filter searches songs as well as albums, the same way the library's
	 * one box does. Song matches render as their own section under the
	 * discography so an album filter never hides a track that matched.
	 */
	const visibleSongs = $derived(
		needles.length === 0
			? []
			: data.songs.filter((song) => matches(`${song.title} ${song.albumTitle}`))
	);

	const groups = $derived.by(() => {
		const map = new SvelteMap<string, AlbumWithTracks[]>();
		for (const album of visibleAlbums) {
			const key = album.primaryType ?? 'Album';
			map.set(key, [...(map.get(key) ?? []), album]);
		}
		return [...map.entries()].sort(
			(a, b) =>
				(TYPE_ORDER.indexOf(a[0]) === -1 ? 99 : TYPE_ORDER.indexOf(a[0])) -
				(TYPE_ORDER.indexOf(b[0]) === -1 ? 99 : TYPE_ORDER.indexOf(b[0]))
		);
	});

	let editOpen = $state(false);
	let editName = $state('');
	let editSortName = $state('');
	let editQualityProfileId = $state('');
	let locationFields = $state<ReturnType<typeof MusicLocationFields>>();
	let savingEdit = $state(false);
	let deleteOpen = $state(false);
	let deleting = $state(false);

	function openEdit() {
		editName = artist.name;
		editSortName = artist.sortName ?? '';
		editQualityProfileId = activeProfile ?? '';
		editOpen = true;
	}

	async function saveEdit() {
		if (savingEdit || editName.trim().length === 0) return;
		savingEdit = true;
		try {
			const response = await fetch(withBase(`/api/music/artists/${artist.id}`), {
				method: 'PATCH',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					name: editName.trim(),
					sortName: editSortName.trim() || null,
					qualityProfileId: editQualityProfileId || null,
					...locationFields?.getChanges()
				})
			});
			const body = await response.json().catch(() => ({}));
			if (!response.ok) {
				toasts.error(body.details ?? body.error ?? m.common_failedToSave());
				return;
			}
			editOpen = false;
			toasts.success(body.moveQueued ? m.music_location_moveQueued() : m.music_artistSaved());
			await refreshAll();
		} catch (err) {
			toasts.error(err instanceof Error ? err.message : m.common_failedToSave());
		} finally {
			savingEdit = false;
		}
	}

	function handleImport() {
		const query = [
			`mediaType=music`,
			`musicKind=artist`,
			`musicId=${encodeURIComponent(artist.id)}`,
			`libraryId=${encodeURIComponent(artist.id)}`,
			`title=${encodeURIComponent(artist.name)}`
		].join('&');
		void goto(resolvePath(`/library/import?${query}`));
	}

	async function unlinkMusicBrainz() {
		const response = await fetch(withBase(`/api/music/artists/${artist.id}/link`), {
			method: 'DELETE'
		}).catch(() => null);
		if (!response?.ok) {
			toasts.error(m.music_unlinkFailed());
			return;
		}
		toasts.success(m.music_unlinkSuccess());
		await refreshAll();
	}

	async function refreshArtist() {
		if (refreshing) return;
		refreshing = true;
		try {
			const response = await fetch(withBase(`/api/music/artists/${artist.id}/refresh`), {
				method: 'POST'
			});
			const body = (await response.json().catch(() => ({}))) as { error?: string };
			if (!response.ok) throw new Error(body.error ?? m.music_refreshFailed());
			toasts.success(m.music_refreshSuccess());
			await refreshAll();
		} catch (error) {
			toasts.error(m.music_refreshFailed(), {
				description: error instanceof Error ? error.message : undefined
			});
		} finally {
			refreshing = false;
		}
	}

	async function removeArtist(deleteFiles: boolean, removeFromLibrary: boolean) {
		if (deleting) return;
		deleting = true;
		try {
			const params = new URLSearchParams({
				deleteFiles: String(deleteFiles),
				removeFromLibrary: String(removeFromLibrary)
			});
			const response = await fetch(withBase(`/api/music/artists/${artist.id}?${params}`), {
				method: 'DELETE'
			});
			if (!response.ok) {
				const body = await response.json().catch(() => ({}));
				toasts.error(body.details ?? body.error ?? m.common_failedToSave());
				return;
			}
			if (removeFromLibrary) {
				toasts.success(m.music_removedArtist({ name: artist.name }));
				await goto(resolvePath('/library/music'));
			} else {
				toasts.success(deleteFiles ? m.music_artistFilesDeleted() : m.library_filesUnmatched());
				deleteOpen = false;
				await refreshAll();
			}
		} catch (err) {
			toasts.error(err instanceof Error ? err.message : m.common_failedToSave());
		} finally {
			deleting = false;
		}
	}

	async function searchDiscography() {
		if (searchingDiscography) return;
		searchingDiscography = true;
		const total = data.albums.filter((album) => !album.hasFile).length;
		let done = 0;
		let batches = 0;
		const attempted = new SvelteSet<string>();
		searchProgress = { done, total };
		try {
			for (;;) {
				const response = await fetch(withBase(`/api/music/artists/${artist.id}/search`), {
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify({ limit: 5, excludeIds: [...attempted] })
				});
				const body = await response.json();
				if (!response.ok) {
					toasts.error(body.details ?? body.error ?? m.music_searchFailed());
					return;
				}
				for (const entry of body.results ?? []) {
					if (entry?.albumId) attempted.add(entry.albumId);
				}
				done += body.searched ?? 0;
				searchProgress = { done, total };
				if (body.grabbed > 0) {
					toasts.success(m.music_discographyGrabbed({ count: body.grabbed }));
				}
				await refreshAll();
				batches += 1;
				if (!body.remaining || (body.searched ?? 0) === 0 || batches >= 12) break;
			}
		} catch (err) {
			toasts.error(err instanceof Error ? err.message : m.music_searchFailed());
		} finally {
			searchingDiscography = false;
			searchProgress = null;
		}
	}

	// Optimistic toggle: null follows the server value, an override survives
	// until the PATCH settles (and reverts on failure).
	let monitoredOverride = $state<boolean | null>(null);
	const monitored = $derived(monitoredOverride ?? Boolean(data.artist.monitored));
	let monitorBusy = $state(false);
	const activeProfile = $derived(artist.qualityProfileId);
	const qualityProfileName = $derived(
		activeProfile
			? (data.qualityProfiles.find((profile) => profile.id === activeProfile)?.name ?? null)
			: data.inheritedProfile.name
	);

	/** Asks, as the series page does, whether monitoring should reach everything below. */
	let monitorPromptOpen = $state(false);

	function toggleMonitor(next: boolean) {
		if (next && data.albums.length > 0) monitorPromptOpen = true;
		else void saveMonitored(next);
	}

	async function saveMonitored(next: boolean, monitorAll = false) {
		monitorPromptOpen = false;
		if (monitorBusy) return;
		monitorBusy = true;
		const previous = monitoredOverride;
		monitoredOverride = next;
		try {
			const response = await fetch(withBase(`/api/music/artists/${artist.id}`), {
				method: 'PATCH',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ monitored: next, monitorAll })
			});
			if (!response.ok) {
				const body = await response.json().catch(() => ({}));
				monitoredOverride = previous;
				toasts.error(body.details ?? body.error ?? m.common_failedToSave());
				return;
			}
			if (monitorAll) await refreshAll();
		} catch (err) {
			monitoredOverride = previous;
			toasts.error(err instanceof Error ? err.message : m.common_failedToSave());
		} finally {
			monitorBusy = false;
		}
	}

	function toggleAlbum(albumId: string) {
		openAlbumId = openAlbumId === albumId ? null : albumId;
	}

	/** Per-album row actions: the same monitor / search / remove set a season row has. */
	const busyAlbumIds = new SvelteSet<string>();
	/** `null` = closed, otherwise scopes the search to that album/track. */
	let searchModalTarget = $state<{
		albumId: string;
		albumTitle: string;
		trackId?: string;
		trackTitle?: string;
	} | null>(null);
	let removeAlbumTarget = $state<AlbumWithTracks | null>(null);
	let removingAlbum = $state(false);

	async function toggleAlbumMonitorRow(album: AlbumWithTracks) {
		if (busyAlbumIds.has(album.id)) return;
		busyAlbumIds.add(album.id);
		try {
			const response = await fetch(withBase(`/api/music/albums/${album.id}`), {
				method: 'PATCH',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ monitored: !album.monitored })
			});
			if (!response.ok) {
				const body = await response.json().catch(() => ({}));
				toasts.error(body.details ?? body.error ?? m.common_failedToSave());
				return;
			}
			await refreshAll();
		} catch (err) {
			toasts.error(err instanceof Error ? err.message : m.common_failedToSave());
		} finally {
			busyAlbumIds.delete(album.id);
		}
	}

	async function toggleTrackMonitorRow(track: { id: string }, next: boolean) {
		try {
			const response = await fetch(withBase(`/api/music/tracks/${track.id}`), {
				method: 'PATCH',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ monitored: next })
			});
			if (!response.ok) {
				const body = await response.json().catch(() => ({}));
				toasts.error(body.details ?? body.error ?? m.common_failedToSave());
				return;
			}
			await refreshAll();
		} catch (err) {
			toasts.error(err instanceof Error ? err.message : m.common_failedToSave());
		}
	}

	async function autoSearchAlbumRow(album: AlbumWithTracks) {
		if (busyAlbumIds.has(album.id)) return;
		busyAlbumIds.add(album.id);
		try {
			const response = await fetch(withBase(`/api/music/albums/${album.id}/auto-search`), {
				method: 'POST'
			});
			const body = await response.json().catch(() => ({}));
			if (body.grabbed) {
				toasts.success(m.music_grabbed({ title: body.release ?? album.title }));
				await refreshAll();
			} else {
				toasts.info(body.error ?? m.music_noReleases());
			}
		} catch (err) {
			toasts.error(err instanceof Error ? err.message : m.music_searchFailed());
		} finally {
			busyAlbumIds.delete(album.id);
		}
	}

	async function removeAlbumRow(deleteFiles: boolean, removeFromLibrary: boolean) {
		const album = removeAlbumTarget;
		if (!album || removingAlbum) return;
		removingAlbum = true;
		try {
			const params = new URLSearchParams({
				deleteFiles: String(deleteFiles),
				removeFromLibrary: String(removeFromLibrary)
			});
			const response = await fetch(withBase(`/api/music/albums/${album.id}?${params}`), {
				method: 'DELETE'
			});
			if (!response.ok) {
				const body = await response.json().catch(() => ({}));
				toasts.error(body.details ?? body.error ?? m.common_failedToSave());
				return;
			}
			if (removeFromLibrary) {
				toasts.success(m.music_removedAlbum({ title: album.title }));
			} else {
				toasts.success(deleteFiles ? m.music_albumFilesDeleted() : m.library_filesUnmatched());
			}
			removeAlbumTarget = null;
			await refreshAll();
		} catch (err) {
			toasts.error(err instanceof Error ? err.message : m.common_failedToSave());
		} finally {
			removingAlbum = false;
		}
	}

	let fileToDelete = $state<{ id: string; name: string } | null>(null);
	let deletingFile = $state(false);

	async function removeTrackFile(deleteFiles: boolean) {
		if (!fileToDelete || deletingFile) return;
		deletingFile = true;
		try {
			const response = await fetch(
				withBase(`/api/music/files/${fileToDelete.id}${deleteFiles ? '' : '?unmatch=true'}`),
				{
					method: 'DELETE'
				}
			);
			const body = await response.json().catch(() => ({}));
			if (!response.ok) {
				toasts.error(body.details ?? body.error ?? m.common_failedToSave());
				return;
			}
			fileToDelete = null;
			await refreshAll();
		} catch (err) {
			toasts.error(err instanceof Error ? err.message : m.common_failedToSave());
		} finally {
			deletingFile = false;
		}
	}

	const imageUrl = $derived(`/api/music/artists/${artist.id}/image`);
	const fallbackImageUrl = $derived(coverAlbum ? `/api/music/albums/${coverAlbum.id}/cover` : null);
</script>

<svelte:head><title>{artist.name} · {m.nav_music()} · Cinephage</title></svelte:head>

<TitleScene covers={[imageUrl, fallbackImageUrl]} />

<div
	class="relative flex w-full flex-col gap-4 overflow-x-hidden px-4 pb-20 md:gap-6 md:px-6 lg:px-8"
>
	<!-- Header -->
	<ArtistHero
		artist={{ ...artist, monitored }}
		downloadsFor={artist.id}
		{imageUrl}
		{fallbackImageUrl}
		albumCount={data.counts.albums}
		inLibraryCount={data.counts.inLibrary}
		songCount={data.counts.songs}
		similarArtists={data.similarArtists}
		fileStats={data.fileStats}
		backHref={musicBackHref ?? data.back.href}
		{backLabel}
		onBack={backTo ? goBack : undefined}
		sourceUrl={artist.mbid ? `https://musicbrainz.org/artist/${artist.mbid}` : null}
		deezerUrl={data.deezerUrl}
		deezerArtistId={data.deezerArtistId}
		readOnly={!isAdminUser}
		onMonitorToggle={isAdminUser ? toggleMonitor : undefined}
		{monitorBusy}
		extraActions={isAdminUser
			? [
					{
						key: 'releases',
						icon: Search,
						label: m.music_findReleases(),
						onSelect: () => (releasesOpen = true)
					}
				]
			: []}
		onSearchDiscography={isAdminUser ? searchDiscography : undefined}
		searching={searchingDiscography}
		searchProgressText={searchProgress
			? m.music_searchProgress({ done: searchProgress.done, total: searchProgress.total })
			: null}
		onEdit={isAdminUser ? openEdit : undefined}
		onRemove={isAdminUser ? () => (deleteOpen = true) : undefined}
		onRefresh={isAdminUser ? refreshArtist : undefined}
		{refreshing}
		onLinkMusicBrainz={isAdminUser && !artist.mbid ? () => (matchOpen = true) : null}
		onUnlinkMusicBrainz={isAdminUser && artist.mbid ? unlinkMusicBrainz : null}
		onImport={isAdminUser ? handleImport : undefined}
	/>

	<!-- Main content: the series page's Seasons panel plus its sidebar. -->
	<div class="grid gap-4 lg:grid-cols-2 lg:gap-6 xl:grid-cols-3">
		<div class="min-w-0 space-y-4 md:col-span-2 lg:col-span-2">
			<div class="flex flex-col gap-1 sm:flex-row sm:items-center sm:justify-between">
				<div class="flex items-center gap-3">
					<h2 class="text-lg font-semibold">{m.music_discography()}</h2>
					<span class="badge badge-ghost badge-sm">{visibleAlbums.length}</span>
				</div>
				{#if data.songs.length > 0}
					<div class="flex items-center justify-end gap-2 sm:flex-1">
						{#if isAdminUser && data.songs.some((song) => song.file)}
							<button class="btn gap-1 btn-ghost btn-sm" onclick={() => (renameOpen = true)}>
								<FileEdit class="h-4 w-4" />
								{m.music_renameFiles()}
							</button>
						{/if}
						<div class="group relative w-full max-w-xs">
							<Search
								class="pointer-events-none absolute top-1/2 left-3.5 z-1 h-4 w-4 -translate-y-1/2 text-base-content/60 transition-colors group-focus-within:text-primary"
							/>
							<input
								type="text"
								class="input w-full rounded-full border-base-content/20 bg-base-200/60 pr-9 pl-10 transition-all duration-200 input-sm placeholder:text-base-content/60 hover:bg-base-200 focus:border-primary/50 focus:bg-base-200 focus:ring-1 focus:ring-primary/20 focus:outline-none"
								placeholder={m.music_filterDiscography()}
								bind:value={filter}
								aria-label={m.music_filterDiscography()}
							/>
							{#if filter}
								<button
									class="absolute top-1/2 right-2 z-1 -translate-y-1/2 cursor-pointer rounded-full p-0.5 text-base-content/60 transition-colors hover:bg-base-300 hover:text-base-content"
									onclick={() => (filter = '')}
									aria-label={m.action_clear()}
								>
									<X class="h-3.5 w-3.5" />
								</button>
							{/if}
						</div>
					</div>
				{/if}
			</div>

			{#if albums.length === 0}
				<div class="rounded-xl bg-base-200 p-8 text-center text-base-content/60">
					<p class="font-medium">{m.music_artistEmpty()}</p>
					<p class="mt-1 text-sm">{m.music_artistEmptyHint()}</p>
				</div>
			{:else if visibleAlbums.length === 0}
				<div class="rounded-xl bg-base-200 p-8 text-center text-sm text-base-content/60">
					{m.music_noFilterMatch()}
				</div>
			{:else}
				{#each groups as [type, groupAlbums] (type)}
					<section class="space-y-2">
						<div class="flex items-center gap-2">
							<h3 class="text-xs font-semibold text-base-content/60">
								{groupLabel(type)}
							</h3>
							<span class="badge badge-ghost badge-xs">{groupAlbums.length}</span>
						</div>
						<AlbumAccordion
							albums={groupAlbums}
							{openAlbumId}
							onToggle={toggleAlbum}
							onMonitorToggle={isAdminUser ? toggleAlbumMonitorRow : undefined}
							artistMonitored={monitored}
							onAutoSearch={isAdminUser ? autoSearchAlbumRow : undefined}
							onRemove={isAdminUser ? (album) => (removeAlbumTarget = album) : undefined}
							{busyAlbumIds}
							onAutoSearchTrack={isAdminUser
								? (_track, album) => autoSearchAlbumRow(album)
								: undefined}
							onOpenSearch={isAdminUser
								? (album) => (searchModalTarget = { albumId: album.id, albumTitle: album.title })
								: undefined}
							onOpenSearchTrack={isAdminUser
								? (track, album) =>
										(searchModalTarget = {
											albumId: album.id,
											albumTitle: album.title,
											trackId: track.id,
											trackTitle: track.title
										})
								: undefined}
							onTrackMonitorToggle={isAdminUser
								? (track, _album, next) => toggleTrackMonitorRow(track, next)
								: undefined}
							onDeleteTrack={isAdminUser
								? (track) => track.file && (fileToDelete = { id: track.file.id, name: track.title })
								: undefined}
						/>
					</section>
				{/each}
			{/if}

			{#if visibleSongs.length > 0}
				<section class="space-y-2 pt-2">
					<div class="flex items-center gap-2">
						<h3 class="text-xs font-semibold text-base-content/60">
							{m.music_tabSongs()}
						</h3>
						<span class="badge badge-ghost badge-xs">{visibleSongs.length}</span>
					</div>
					<TrackTable tracks={visibleSongs} showArtist={false} />
				</section>
			{/if}
		</div>

		<!-- Sidebar -->
		<div class="min-w-0 space-y-4 md:space-y-6">
			<Panel title={m.common_details()}>
				<dl class="space-y-2 text-sm">
					{#if artist.genres && artist.genres.length > 0}
						<FactRow label={m.music_genreLabel()} variant="block">
							<div class="flex flex-wrap gap-1">
								{#each artist.genres.slice(0, 8) as genre (genre)}
									<span class="badge badge-xs badge-accent">{genre}</span>
								{/each}
								{#if artist.genres.length > 8}
									<span
										class="badge badge-ghost badge-xs"
										title={artist.genres.slice(8).join(', ')}
									>
										+{artist.genres.length - 8}
									</span>
								{/if}
							</div>
						</FactRow>
					{/if}
					{#if artist.country}
						<FactRow label={m.music_country()} value={artist.country} />
					{/if}
					<FactRow
						label={m.music_qualityProfile()}
						value={qualityProfileName ?? m.common_default()}
					/>
					<FactRow label={m.music_tabAlbums()} value={data.counts.albums} />
					<FactRow label={m.music_tabSongs()} value={data.counts.songs} />
					<FactRow label={m.music_tracksPresentLabel()} value={data.fileStats.count} />
					{#if artist.mbid}
						<FactRow
							label="MusicBrainz"
							value={artist.mbid}
							href={`https://musicbrainz.org/artist/${artist.mbid}`}
							mono
						/>
					{/if}
					{#if artistPath}
						<FactRow label={m.common_path()} variant="block" mono>{artistPath}</FactRow>
					{/if}
				</dl>
			</Panel>
		</div>
	</div>
</div>

<ModalWrapper
	open={editOpen}
	onClose={() => (editOpen = false)}
	maxWidth="lg"
	labelledBy="artist-edit-modal-title"
>
	<ModalHeader title={m.music_editArtist()} onClose={() => (editOpen = false)} />

	<div class="mb-6 rounded-lg bg-base-200 p-3">
		<div class="font-medium">{artist.name}</div>
	</div>

	<form
		class="space-y-6"
		onsubmit={(event) => {
			event.preventDefault();
			saveEdit();
		}}
	>
		<section class="space-y-3">
			<SectionHeader title={m.library_metadata_section()} />
			<div class="grid grid-cols-2 gap-3">
				<div class="form-control col-span-2 w-full">
					<label class="label py-0.5" for="artist-name">
						<span class="label-text text-xs text-base-content/80">{m.common_name()}</span>
					</label>
					<input
						id="artist-name"
						class="input-bordered input w-full input-sm"
						bind:value={editName}
						disabled={savingEdit}
					/>
				</div>
				<div class="form-control col-span-2 w-full">
					<label class="label py-0.5" for="artist-sort-name">
						<span class="label-text text-xs text-base-content/80">{m.music_sortName()}</span>
					</label>
					<input
						id="artist-sort-name"
						class="input-bordered input w-full input-sm"
						bind:value={editSortName}
						placeholder={artist.name}
						disabled={savingEdit}
					/>
				</div>
			</div>
		</section>

		<section class="space-y-3">
			<SectionHeader title={m.common_qualityProfile()} />
			<div class="form-control w-full">
				<select
					class="select-bordered select w-full select-sm"
					bind:value={editQualityProfileId}
					disabled={savingEdit}
				>
					<option value="" hidden>{data.inheritedProfile.name}</option>
					<option value={data.inheritedProfile.id}>{data.inheritedProfile.name}</option>
					{#each data.qualityProfiles.filter((profile) => profile.id !== data.inheritedProfile.id) as profile (profile.id)}
						<option value={profile.id}>{profile.name}</option>
					{/each}
				</select>
			</div>
		</section>

		<section class="space-y-3">
			<SectionHeader title={m.common_files()} />
			<MusicLocationFields
				bind:this={locationFields}
				open={editOpen}
				idPrefix="artist"
				location={data.location}
				rootFolders={data.rootFolders}
				disabled={savingEdit}
			/>
		</section>

		<ModalFooter
			onCancel={() => (editOpen = false)}
			onSave={saveEdit}
			saving={savingEdit}
			saveDisabled={!editName.trim()}
			saveLabel={savingEdit ? m.common_saving() : m.action_save()}
		/>
	</form>
</ModalWrapper>

{#if searchModalTarget}
	<MusicSearchModal
		open={searchModalTarget !== null}
		albumId={searchModalTarget.albumId}
		albumTitle={searchModalTarget.albumTitle}
		artistName={artist.name}
		trackId={searchModalTarget.trackId}
		trackTitle={searchModalTarget.trackTitle}
		onClose={() => (searchModalTarget = null)}
	/>
{/if}

<ArtistReleasesModal
	open={releasesOpen}
	artistId={artist.id}
	artistName={artist.name}
	onClose={() => (releasesOpen = false)}
/>

<DeleteConfirmationModal
	open={removeAlbumTarget !== null}
	title={m.music_removeAlbum()}
	itemName={removeAlbumTarget?.title ?? ''}
	hasFiles={Boolean(removeAlbumTarget?.hasFile) || Boolean(removeAlbumTarget?.streamSource)}
	loading={removingAlbum}
	onConfirm={removeAlbumRow}
	onCancel={() => (removeAlbumTarget = null)}
/>

<DeleteConfirmationModal
	open={fileToDelete !== null}
	title={m.music_deleteFileTitle()}
	itemName={fileToDelete?.name ?? ''}
	allowRemoveFromLibrary={false}
	hasFiles={true}
	loading={deletingFile}
	onConfirm={removeTrackFile}
	onCancel={() => (fileToDelete = null)}
/>

<RenamePreviewModal
	open={renameOpen}
	mediaType="music"
	mediaId={artist.id}
	wholeArtist
	mediaTitle={artist.name}
	onClose={() => (renameOpen = false)}
	onRenamed={() => refreshAll()}
/>

<MusicMatchModal
	open={matchOpen}
	kind="artist"
	mediaId={artist.id}
	currentTitle={artist.name}
	onClose={() => (matchOpen = false)}
	onSuccess={async () => {
		await refreshAll();
	}}
/>

<DeleteConfirmationModal
	open={deleteOpen}
	title={m.music_removeArtist({ name: artist.name })}
	itemName={artist.name}
	hasFiles={data.fileStats.count > 0}
	loading={deleting}
	onConfirm={removeArtist}
	onCancel={() => (deleteOpen = false)}
/>

<ModalWrapper open={monitorPromptOpen} onClose={() => (monitorPromptOpen = false)} maxWidth="sm">
	<h3 class="mb-4 text-lg font-bold">{m.music_monitorPromptTitle()}</h3>
	<p class="py-2 text-base-content/80">{m.music_monitorPromptBody()}</p>
	<div class="modal-action">
		<button type="button" class="btn btn-ghost" onclick={() => saveMonitored(true)}>
			{m.music_monitorArtistOnly()}
		</button>
		<button type="button" class="btn btn-primary" onclick={() => saveMonitored(true, true)}>
			{m.music_monitorEverything()}
		</button>
	</div>
</ModalWrapper>

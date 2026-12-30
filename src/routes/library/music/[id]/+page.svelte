<script lang="ts">
	import TitleScene from '#lib/components/scene/TitleScene.svelte';
	import { isAlbumPartiallyMonitored } from '#lib/components/music/music-card.js';
	import { page } from '$app/state';
	import { withBase } from '#lib/paths.js';
	import { resolvePath } from '#lib/utils/routing.js';
	import { goto, refreshAll } from '$app/navigation';
	import type { PageData } from './$types.js';
	import { Flag, FileEdit, Search, X, EighthNotes } from '@lucide/svelte';
	import * as m from '#lib/paraglide/messages.js';
	import AlbumHero from '#lib/components/music/AlbumHero.svelte';
	import AlbumEditModal from '#lib/components/music/AlbumEditModal.svelte';
	import ReportProblemModal from '#lib/components/problem-reports/ReportProblemModal.svelte';
	import type { AlbumEditData } from '#lib/components/music/music-card.js';
	import TrackList from '#lib/components/music/TrackList.svelte';
	import MusicSearchModal from '#lib/components/music/MusicSearchModal.svelte';
	import MusicMatchModal from '#lib/components/music/MusicMatchModal.svelte';
	import RenamePreviewModal from '#lib/components/library/RenamePreviewModal.svelte';
	import { DeleteConfirmationModal } from '#lib/components/ui/modal/index.js';
	import Panel from '#lib/components/ui/Panel.svelte';
	import FactRow from '#lib/components/ui/FactRow.svelte';
	import LibraryMediaCard from '#lib/components/library/LibraryMediaCard.svelte';
	import { albumCardView } from '#lib/components/library/media-view.js';
	import { toasts } from '#lib/stores/toast.svelte.js';
	import { SvelteSet } from 'svelte/reactivity';
	import { getLibraryDetailBackHref } from '#lib/utils/libraryReturnNavigation.js';
	import { formatDisplayDateShort } from '#lib/utils/format.js';

	let { data }: { data: PageData } = $props();
	// Viewers browse; managing the library is admin-only, as for movies and TV.
	const isAdminUser = $derived(data.user?.role === 'admin');

	let reportOpen = $state(false);
	// The exact filtered/tabbed list URL the user left, not a hardcoded
	// `/library/music` - the same pattern movies/TV detail pages use.
	const musicBackHref = $derived(getLibraryDetailBackHref('music', '/library/music'));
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

	const album = $derived(data.album);

	const qualityProfileName = $derived(
		album.qualityProfileId
			? (data.qualityProfiles.find((profile) => profile.id === album.qualityProfileId)?.name ??
					null)
			: data.inheritedProfile.name
	);
	// The toggle is optimistic: null means "whatever the server sent", and a
	// failure puts the override back rather than leaving the UI lying.
	let monitoredOverride = $state<boolean | null>(null);
	const monitored = $derived(monitoredOverride ?? Boolean(data.album.monitored));
	let monitorBusy = $state(false);
	let editOpen = $state(false);
	let editSaving = $state(false);
	let fileToDelete = $state<{ id: string; name: string } | null>(null);
	let deletingFile = $state(false);

	/** `null` = closed, `{}` = album-level search, `{trackId, trackTitle}` = track-level. */
	let searchModalTarget = $state<{ trackId?: string; trackTitle?: string } | null>(null);

	// The library list's manual-search button lands here with ?search=1: open the
	// search modal once, the way the movie row's manual action does.
	let autoSearchHandled = false;
	$effect(() => {
		if (autoSearchHandled) return;
		if (new URLSearchParams(window.location.search).get('search') !== '1') return;
		autoSearchHandled = true;
		searchModalTarget = {};
	});

	let trackFilter = $state('');
	const visibleTracks = $derived.by(() => {
		const needle = trackFilter.trim().toLowerCase();
		if (!needle) return album.tracks;
		return album.tracks.filter((track) => track.title.toLowerCase().includes(needle));
	});

	let deleteOpen = $state(false);
	let tracksDeleteOpen = $state(false);
	let deleting = $state(false);
	let refreshing = $state(false);
	let renameOpen = $state(false);
	let matchOpen = $state(false);

	async function toggleMonitor(next: boolean) {
		if (monitorBusy) return;
		monitorBusy = true;
		const previous = monitoredOverride;
		monitoredOverride = next;
		try {
			const response = await fetch(withBase(`/api/music/albums/${album.id}`), {
				method: 'PATCH',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ monitored: next })
			});
			if (!response.ok) {
				const body = await response.json().catch(() => ({}));
				monitoredOverride = previous;
				toasts.error(body.details ?? body.error ?? m.common_failedToSave());
			}
		} catch (err) {
			monitoredOverride = previous;
			toasts.error(err instanceof Error ? err.message : m.common_failedToSave());
		} finally {
			monitorBusy = false;
		}
	}

	async function saveAlbumEdit(patch: AlbumEditData) {
		if (editSaving) return;
		editSaving = true;
		try {
			const response = await fetch(withBase(`/api/music/albums/${album.id}`), {
				method: 'PATCH',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify(patch)
			});
			const body = await response.json().catch(() => ({}));
			if (!response.ok) {
				toasts.error(body.details ?? body.error ?? m.common_failedToSave());
				return;
			}
			editOpen = false;
			if (body.moveQueued) toasts.success(m.music_location_moveQueued());
			await refreshAll();
		} catch (err) {
			toasts.error(err instanceof Error ? err.message : m.common_failedToSave());
		} finally {
			editSaving = false;
		}
	}

	async function refreshAlbum() {
		if (refreshing) return;
		refreshing = true;
		try {
			const response = await fetch(withBase(`/api/music/albums/${album.id}/refresh`), {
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

	async function removeFile(deleteFiles: boolean) {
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

	function handleImport() {
		const query = [
			`mediaType=music`,
			`musicKind=album`,
			`musicId=${encodeURIComponent(album.id)}`,
			`libraryId=${encodeURIComponent(album.id)}`,
			`title=${encodeURIComponent(album.title)}`,
			...(album.year ? [`year=${encodeURIComponent(String(album.year))}`] : [])
		].join('&');
		void goto(resolvePath(`/library/import?${query}`));
	}

	async function performAlbumDelete(deleteFiles: boolean, removeFromLibrary: boolean) {
		if (deleting) return;
		deleting = true;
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
				toasts.error(body.details ?? body.error ?? m.music_failedToDeleteAlbum());
				return;
			}
			if (removeFromLibrary) {
				toasts.success(m.music_removedAlbum({ title: album.title }));
				await goto(resolvePath('/library/music'));
			} else {
				toasts.success(deleteFiles ? m.music_albumFilesDeleted() : m.library_filesUnmatched());
				deleteOpen = false;
				tracksDeleteOpen = false;
				await refreshAll();
			}
		} catch (err) {
			toasts.error(err instanceof Error ? err.message : m.music_failedToDeleteAlbum());
		} finally {
			deleting = false;
		}
	}

	/** Per-track row action: the album is what gets searched, from any of its songs. */
	const busyTrackIds = new SvelteSet<string>();

	async function autoSearchFromTrack(track: { id: string }) {
		if (busyTrackIds.has(track.id)) return;
		busyTrackIds.add(track.id);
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
			busyTrackIds.delete(track.id);
		}
	}

	async function toggleTrackMonitor(track: { id: string }, next: boolean) {
		if (busyTrackIds.has(track.id)) return;
		busyTrackIds.add(track.id);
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
		} finally {
			busyTrackIds.delete(track.id);
		}
	}

	/** Tracks header's lightning bolt - the album-wide counterpart of a
	 *  season's "auto-grab season pack", same endpoint as the per-track one. */
	let albumAutoSearching = $state(false);
	async function autoSearchAlbum() {
		if (albumAutoSearching) return;
		albumAutoSearching = true;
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
			albumAutoSearching = false;
		}
	}

	const coverUrl = $derived(album.hasCover ? `/api/music/albums/${album.id}/cover` : null);
</script>

<svelte:head><title>{album.title} · {m.nav_music()} · Cinephage</title></svelte:head>

<TitleScene covers={[coverUrl]} />

<div
	class="relative flex w-full flex-col gap-4 overflow-x-hidden px-4 pb-20 md:gap-6 md:px-6 lg:px-8"
>
	<!-- Header -->
	<AlbumHero
		album={{ ...album, monitored }}
		downloadsFor={album.id}
		{coverUrl}
		artistHref={`/library/music/artist/${album.artistId}`}
		backHref={musicBackHref ?? data.back.href}
		{backLabel}
		onBack={backTo ? goBack : undefined}
		readOnly={!isAdminUser}
		onMonitorToggle={isAdminUser ? toggleMonitor : undefined}
		{monitorBusy}
		onAutoSearch={isAdminUser ? autoSearchAlbum : undefined}
		autoSearching={albumAutoSearching}
		onFindReleases={isAdminUser ? () => (searchModalTarget = {}) : undefined}
		onImport={isAdminUser ? handleImport : undefined}
		onEdit={isAdminUser ? () => (editOpen = true) : undefined}
		onRemove={isAdminUser ? () => (deleteOpen = true) : undefined}
		onRefresh={isAdminUser ? refreshAlbum : undefined}
		{refreshing}
		onChangeMatch={isAdminUser ? () => (matchOpen = true) : undefined}
		extraActions={album.hasFile
			? [
					{
						key: 'report',
						icon: Flag,
						label: m.problems_action(),
						iconOnly: true,
						onSelect: () => (reportOpen = true)
					}
				]
			: []}
	/>
	<ReportProblemModal
		open={reportOpen}
		mediaType="album"
		mediaId={album.id}
		title={`${album.artistName} - ${album.title}`}
		onClose={() => (reportOpen = false)}
	/>

	<!-- Main content: the movie detail page's grid, with tracks for files. -->
	<div class="grid gap-4 lg:grid-cols-2 lg:gap-6 xl:grid-cols-3">
		<div class="min-w-0 md:col-span-2 lg:col-span-2">
			{#if album.tracks.length > 0}
				<div class="mb-3 flex flex-wrap items-center justify-end gap-2">
					<!-- A streamed album owns no audio, but its shortcuts rename too. -->
					{#if isAdminUser && album.tracks.some((track) => track.file)}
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
							placeholder={m.music_filterTracks()}
							bind:value={trackFilter}
							aria-label={m.music_filterTracks()}
						/>
						{#if trackFilter}
							<button
								class="absolute top-1/2 right-2 z-1 -translate-y-1/2 cursor-pointer rounded-full p-0.5 text-base-content/60 transition-colors hover:bg-base-300 hover:text-base-content"
								onclick={() => (trackFilter = '')}
								aria-label={m.action_clear()}
							>
								<X class="h-3.5 w-3.5" />
							</button>
						{/if}
					</div>
				</div>
			{/if}

			{#if album.tracks.length === 0}
				<div class="rounded-lg bg-base-300/40 px-6 py-12 text-center text-sm text-base-content/60">
					{m.music_noTracks()}
				</div>
			{:else}
				<TrackList
					tracks={visibleTracks}
					artistName={album.artistName}
					{monitored}
					partiallyMonitored={isAlbumPartiallyMonitored({ monitored, tracks: album.tracks })}
					artistMonitored={album.artistMonitored}
					onMonitorToggle={isAdminUser ? toggleMonitor : undefined}
					{monitorBusy}
					onAutoSearchAlbum={isAdminUser ? autoSearchAlbum : undefined}
					autoSearchingAlbum={albumAutoSearching}
					onSearchAlbum={isAdminUser ? () => (searchModalTarget = {}) : undefined}
					onDeleteFiles={isAdminUser ? () => (tracksDeleteOpen = true) : undefined}
					deletingFiles={deleting}
					onTrackMonitorToggle={isAdminUser ? toggleTrackMonitor : undefined}
					onAutoSearch={isAdminUser ? autoSearchFromTrack : undefined}
					onOpenSearch={isAdminUser
						? (track) => (searchModalTarget = { trackId: track.id, trackTitle: track.title })
						: undefined}
					onDeleteFile={isAdminUser
						? (track) => track.file && (fileToDelete = { id: track.file.id, name: track.title })
						: undefined}
					{busyTrackIds}
				/>
			{/if}

			{#if data.moreFromArtist.length > 0}
				{const moreFromArtistText = $derived(m.music_moreFromArtist({ artist: album.artistName }))}
				{const [moreFromArtistBefore, moreFromArtistAfter] = $derived(
					moreFromArtistText.split(album.artistName)
				)}
				<div class="mt-8 rounded-xl bg-base-200">
					<div class="flex items-center gap-2 p-4 pb-3 md:p-6">
						<EighthNotes class="h-4 w-4 shrink-0 text-primary" />
						<h2 class="text-lg font-semibold">
							{moreFromArtistBefore}<span class="text-primary">
								{album.artistName}
							</span>{moreFromArtistAfter}
						</h2>
					</div>
					<div
						class="grid grid-cols-3 gap-3 px-4 pb-4 sm:grid-cols-4 md:px-6 lg:grid-cols-5 xl:grid-cols-6"
					>
						{#each data.moreFromArtist as entry, index (entry.id)}
							<div
								class={index >= 10
									? 'hidden xl:block'
									: index >= 8
										? 'hidden lg:block'
										: index >= 6
											? 'hidden sm:block'
											: ''}
							>
								<LibraryMediaCard view={albumCardView(entry)} />
							</div>
						{/each}
					</div>
				</div>
			{/if}
		</div>

		<!-- Sidebar: the same details grammar as the movie and series pages. -->
		<div class="min-w-0 space-y-4 md:space-y-6">
			<Panel title={m.common_details()}>
				<dl class="space-y-2 text-sm">
					<FactRow label={m.music_tabArtist()}>
						<a
							class="link link-primary"
							href={resolvePath(`/library/music/artist/${album.artistId}`)}
						>
							{album.artistName}
						</a>
					</FactRow>
					{#if album.genres && album.genres.length > 0}
						<FactRow label={m.common_genres()} variant="block">
							<div class="flex flex-wrap gap-1">
								{#each album.genres.slice(0, 8) as genre (genre)}
									<span class="badge badge-ghost badge-sm">{genre}</span>
								{/each}
								{#if album.genres.length > 8}
									<span class="badge badge-ghost badge-xs" title={album.genres.slice(8).join(', ')}>
										+{album.genres.length - 8}
									</span>
								{/if}
							</div>
						</FactRow>
					{/if}
					<FactRow
						label={m.music_qualityProfile()}
						value={qualityProfileName ?? m.common_default()}
					/>
					{#if album.primaryType}
						<FactRow
							label={m.music_typeLabel()}
							value={[album.primaryType, ...(album.secondaryTypes ?? [])].join(', ')}
						/>
					{/if}
					{#if album.added}
						<FactRow label={m.common_added()} value={formatDisplayDateShort(album.added)} />
					{/if}
					{#if album.labelName}
						<FactRow label={m.music_labelLabel()} value={album.labelName} />
					{/if}
					{#if album.catalogNumber}
						<FactRow label={m.music_catalogNumber()} value={album.catalogNumber} mono />
					{/if}
					{#if album.barcode}
						<FactRow label={m.music_barcode()} value={album.barcode} mono />
					{/if}
					{#if album.country}
						<FactRow label={m.music_country()} value={album.country} />
					{/if}
					{#if album.mbid}
						<FactRow
							label="MusicBrainz"
							value={album.mbid}
							href={`https://musicbrainz.org/release-group/${album.mbid}`}
							mono
						/>
					{/if}
					{#if album.path}
						<FactRow label={m.common_path()} variant="block" mono>{album.path}</FactRow>
					{/if}
				</dl>
			</Panel>
		</div>
	</div>
</div>

<RenamePreviewModal
	open={renameOpen}
	mediaType="music"
	mediaId={album.id}
	mediaTitle={`${album.artistName} - ${album.title}`}
	onClose={() => (renameOpen = false)}
	onRenamed={() => refreshAll()}
/>

<MusicSearchModal
	open={searchModalTarget !== null}
	albumId={album.id}
	albumTitle={album.title}
	artistName={album.artistName}
	trackId={searchModalTarget?.trackId}
	trackTitle={searchModalTarget?.trackTitle}
	onClose={() => (searchModalTarget = null)}
/>

<MusicMatchModal
	open={matchOpen}
	kind="album"
	mediaId={album.id}
	currentTitle={album.title}
	artistName={album.artistName}
	onClose={() => (matchOpen = false)}
	onSuccess={async () => {
		await refreshAll();
	}}
/>

<AlbumEditModal
	open={editOpen}
	{album}
	location={data.location}
	rootFolders={data.rootFolders}
	qualityProfiles={data.qualityProfiles}
	inheritedProfile={data.inheritedProfile}
	saving={editSaving}
	onClose={() => (editOpen = false)}
	onSave={saveAlbumEdit}
/>

<DeleteConfirmationModal
	open={fileToDelete !== null}
	title={m.music_deleteFileTitle()}
	itemName={fileToDelete?.name ?? ''}
	allowRemoveFromLibrary={false}
	hasFiles={true}
	loading={deletingFile}
	onConfirm={removeFile}
	onCancel={() => (fileToDelete = null)}
/>

<DeleteConfirmationModal
	open={deleteOpen}
	title={m.music_deleteAlbumTitle()}
	itemName={album.title}
	hasFiles={Boolean(album.hasFile) || Boolean(album.streamSource)}
	loading={deleting}
	onConfirm={performAlbumDelete}
	onCancel={() => (deleteOpen = false)}
/>

<!-- Bulk "delete track files" from the Tracks header - the season row's
     quick delete, scoped to files only (no "remove from library" here). -->
<DeleteConfirmationModal
	open={tracksDeleteOpen}
	title={m.music_deleteTracksTitle()}
	itemName={album.title}
	allowRemoveFromLibrary={false}
	hasFiles={Boolean(album.hasFile) || Boolean(album.streamSource)}
	loading={deleting}
	onConfirm={(deleteFiles) => performAlbumDelete(deleteFiles, false)}
	onCancel={() => (tracksDeleteOpen = false)}
/>

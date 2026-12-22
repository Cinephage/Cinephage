<script lang="ts">
	import { withBase } from '#lib/paths.js';
	import { resolvePath } from '#lib/utils/routing.js';
	import { invalidateAll, goto } from '$app/navigation';
	import type { PageData } from './$types.js';
	import { LoaderCircle, Search, X } from '@lucide/svelte';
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
		ConfirmationModal,
		DeleteConfirmationModal,
		ModalWrapper
	} from '#lib/components/ui/modal/index.js';
	import Panel from '#lib/components/ui/Panel.svelte';
	import FactRow from '#lib/components/ui/FactRow.svelte';
	import { getLibraryDetailBackHref } from '#lib/utils/libraryReturnNavigation.js';

	let { data }: { data: PageData } = $props();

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
					qualityProfileId: editQualityProfileId || null
				})
			});
			if (!response.ok) {
				const body = await response.json().catch(() => ({}));
				toasts.error(body.details ?? body.error ?? m.common_failedToSave());
				return;
			}
			editOpen = false;
			toasts.success(m.music_artistSaved());
			await invalidateAll();
		} catch (err) {
			toasts.error(err instanceof Error ? err.message : m.common_failedToSave());
		} finally {
			savingEdit = false;
		}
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
			await invalidateAll();
		} catch (error) {
			toasts.error(m.music_refreshFailed(), {
				description: error instanceof Error ? error.message : undefined
			});
		} finally {
			refreshing = false;
		}
	}

	async function removeArtist() {
		if (deleting) return;
		deleting = true;
		try {
			const response = await fetch(withBase(`/api/music/artists/${artist.id}`), {
				method: 'DELETE'
			});
			if (!response.ok) {
				const body = await response.json().catch(() => ({}));
				toasts.error(body.details ?? body.error ?? m.common_failedToSave());
				return;
			}
			toasts.success(m.music_removedArtist({ name: artist.name }));
			await goto(resolvePath('/library/music'));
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
				await invalidateAll();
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
	let addingMissing = $state(false);
	// Profile assignment: null = inherit the default; override follows the same
	// optimistic pattern as the monitor toggle.
	let profileOverride = $state<string | null | undefined>(undefined);
	let profileBusy = $state(false);
	const activeProfile = $derived(
		profileOverride !== undefined ? profileOverride : artist.qualityProfileId
	);

	async function saveProfile(next: string | null) {
		if (profileBusy || next === activeProfile) return;
		profileBusy = true;
		const previous = profileOverride;
		profileOverride = next;
		try {
			const response = await fetch(withBase(`/api/music/artists/${artist.id}`), {
				method: 'PATCH',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ qualityProfileId: next })
			});
			if (!response.ok) {
				const body = await response.json().catch(() => ({}));
				profileOverride = previous;
				toasts.error(body.details ?? body.error ?? m.common_failedToSave());
			}
		} catch (err) {
			profileOverride = previous;
			toasts.error(err instanceof Error ? err.message : m.common_failedToSave());
		} finally {
			profileBusy = false;
		}
	}

	async function toggleMonitor(next: boolean) {
		if (monitorBusy) return;
		monitorBusy = true;
		const previous = monitoredOverride;
		monitoredOverride = next;
		try {
			const response = await fetch(withBase(`/api/music/artists/${artist.id}`), {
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

	/**
	 * Pull the rest of the discography. The server writes a bounded batch and
	 * reports what is left, so the loop keeps going until the discography is
	 * complete or the batch cap is hit - the same shape the add-modal uses.
	 */
	async function addMissing() {
		if (addingMissing || !artist.mbid) return;
		addingMissing = true;
		let added = 0;
		let batches = 0;
		try {
			for (;;) {
				const response = await fetch(withBase('/api/music/artists'), {
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify({
						artist: { mbid: artist.mbid, name: artist.name, sortName: artist.sortName ?? null },
						limit: 25,
						searchOnAdd: true
					})
				});
				const body = await response.json();
				if (!response.ok) {
					toasts.error(body.details ?? body.error ?? m.music_addFailed());
					return;
				}
				batches += 1;
				added += body.added ?? 0;
				toasts.info(
					m.music_addingArtist({ artist: artist.name, added, remaining: body.remaining ?? 0 })
				);
				await invalidateAll();
				if (!body.remaining || batches >= 12) break;
			}
		} catch (err) {
			toasts.error(err instanceof Error ? err.message : m.music_addFailed());
		} finally {
			addingMissing = false;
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
			await invalidateAll();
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
			await invalidateAll();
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
				await invalidateAll();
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
		// Neither box checked has nothing to do - matches the album detail
		// page's own "both unchecked" no-op.
		if (!deleteFiles && !removeFromLibrary) {
			removeAlbumTarget = null;
			return;
		}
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
				toasts.success(m.music_albumFilesDeleted());
			}
			removeAlbumTarget = null;
			await invalidateAll();
		} catch (err) {
			toasts.error(err instanceof Error ? err.message : m.common_failedToSave());
		} finally {
			removingAlbum = false;
		}
	}

	let fileToDelete = $state<{ id: string; name: string } | null>(null);
	let deletingFile = $state(false);

	async function removeTrackFile(deleteFiles: boolean) {
		if (!fileToDelete || deletingFile || !deleteFiles) {
			if (!deleteFiles) fileToDelete = null;
			return;
		}
		deletingFile = true;
		try {
			const response = await fetch(withBase(`/api/music/files/${fileToDelete.id}`), {
				method: 'DELETE'
			});
			const body = await response.json().catch(() => ({}));
			if (!response.ok) {
				toasts.error(body.details ?? body.error ?? m.common_failedToSave());
				return;
			}
			fileToDelete = null;
			await invalidateAll();
		} catch (err) {
			toasts.error(err instanceof Error ? err.message : m.common_failedToSave());
		} finally {
			deletingFile = false;
		}
	}
</script>

<svelte:head><title>{artist.name} · {m.nav_music()} · Cinephage</title></svelte:head>

<div class="flex w-full flex-col gap-4 overflow-x-hidden px-4 pb-20 md:gap-6 md:px-6 lg:px-8">
	<!-- Header -->
	<ArtistHero
		artist={{ ...artist, monitored }}
		backdropUrl={coverAlbum ? `/api/music/albums/${coverAlbum.id}/cover` : null}
		albumCount={data.counts.albums}
		inLibraryCount={data.counts.inLibrary}
		songCount={data.counts.songs}
		featured={data.featured}
		backHref={musicBackHref ?? '/library/music'}
		backLabel={m.nav_music()}
		sourceUrl={artist.mbid ? `https://musicbrainz.org/artist/${artist.mbid}` : null}
		onMonitorToggle={toggleMonitor}
		{monitorBusy}
		extraActions={[
			{
				key: 'releases',
				icon: Search,
				label: m.music_findReleases(),
				onSelect: () => (releasesOpen = true)
			}
		]}
		onSearchDiscography={searchDiscography}
		searching={searchingDiscography}
		searchProgressText={searchProgress
			? m.music_searchProgress({ done: searchProgress.done, total: searchProgress.total })
			: null}
		onAddMissing={artist.mbid ? addMissing : null}
		{addingMissing}
		onEdit={openEdit}
		onRemove={() => (deleteOpen = true)}
		onRefresh={refreshArtist}
		{refreshing}
		onChangeMatch={() => (matchOpen = true)}
	/>

	<!-- Main content: the series page's Seasons panel plus its sidebar. -->
	<div class="grid gap-4 lg:grid-cols-2 lg:gap-6 xl:grid-cols-3">
		<div class="min-w-0 space-y-4 md:col-span-2 lg:col-span-2">
			<div class="flex flex-col gap-1 sm:flex-row sm:items-center sm:justify-between">
				<div class="flex items-center gap-3">
					<h2 class="text-lg font-semibold">{m.music_discography()}</h2>
					<span class="badge badge-ghost badge-sm">{visibleAlbums.length}</span>
				</div>
				<div class="group relative w-full max-w-xs">
					<Search
						class="pointer-events-none absolute top-1/2 left-3.5 z-1 h-4 w-4 -translate-y-1/2 text-base-content/40 transition-colors group-focus-within:text-primary"
					/>
					<input
						type="text"
						class="input w-full rounded-full border-base-content/20 bg-base-200/60 pr-9 pl-10 transition-all duration-200 input-sm placeholder:text-base-content/40 hover:bg-base-200 focus:border-primary/50 focus:bg-base-200 focus:ring-1 focus:ring-primary/20 focus:outline-none"
						placeholder={m.music_filterDiscography()}
						bind:value={filter}
						aria-label={m.music_filterDiscography()}
					/>
					{#if filter}
						<button
							class="absolute top-1/2 right-2 -translate-y-1/2 cursor-pointer rounded-full p-0.5 text-base-content/40 transition-colors hover:bg-base-300 hover:text-base-content"
							onclick={() => (filter = '')}
							aria-label={m.action_clear()}
						>
							<X class="h-3.5 w-3.5" />
						</button>
					{/if}
				</div>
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
							<h3 class="text-xs font-semibold tracking-wide text-base-content/45 uppercase">
								{groupLabel(type)}
							</h3>
							<span class="badge badge-ghost badge-xs">{groupAlbums.length}</span>
						</div>
						<AlbumAccordion
							albums={groupAlbums}
							{openAlbumId}
							onToggle={toggleAlbum}
							onMonitorToggle={toggleAlbumMonitorRow}
							onAutoSearch={autoSearchAlbumRow}
							onRemove={(album) => (removeAlbumTarget = album)}
							{busyAlbumIds}
							onAutoSearchTrack={(_track, album) => autoSearchAlbumRow(album)}
							onOpenSearchTrack={(track, album) =>
								(searchModalTarget = {
									albumId: album.id,
									albumTitle: album.title,
									trackId: track.id,
									trackTitle: track.title
								})}
							onTrackMonitorToggle={(track, _album, next) => toggleTrackMonitorRow(track, next)}
							onDeleteTrack={(track) =>
								track.file && (fileToDelete = { id: track.file.id, name: track.title })}
						/>
					</section>
				{/each}
			{/if}

			{#if visibleSongs.length > 0}
				<section class="space-y-2 pt-2">
					<div class="flex items-center gap-2">
						<h3 class="text-xs font-semibold tracking-wide text-base-content/45 uppercase">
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
						<FactRow label={m.music_genreLabel()}>
							<span class="flex flex-wrap gap-1 sm:justify-end">
								{#each artist.genres as genre (genre)}
									<span class="badge badge-ghost badge-sm">{genre}</span>
								{/each}
							</span>
						</FactRow>
					{/if}
					{#if artist.country}
						<FactRow label={m.music_country()} value={artist.country} />
					{/if}
					<FactRow label={m.music_qualityProfile()}>
						<select
							class="select-bordered select select-xs"
							value={activeProfile ?? ''}
							disabled={profileBusy}
							onchange={(event) => saveProfile(event.currentTarget.value || null)}
						>
							<option value="" hidden>{data.inheritedProfile.name}</option>
							<option value={data.inheritedProfile.id}>{data.inheritedProfile.name}</option>
							{#each data.qualityProfiles.filter((profile) => profile.id !== data.inheritedProfile.id) as profile (profile.id)}
								<option value={profile.id}>{profile.name}</option>
							{/each}
						</select>
					</FactRow>
					<FactRow label={m.music_tabAlbums()} value={data.counts.albums} />
					<FactRow label={m.music_inLibrary()} value={data.counts.inLibrary} />
					<FactRow label={m.music_tabSongs()} value={data.counts.songs} />
					{#if artist.mbid}
						<FactRow label="MusicBrainz" value={artist.mbid} mono title={artist.mbid} />
					{/if}
				</dl>
			</Panel>
		</div>
	</div>
</div>

<ModalWrapper open={editOpen} onClose={() => (editOpen = false)} maxWidth="lg">
	<h2 class="text-lg font-bold">{m.music_editArtist()}</h2>
	<form
		class="mt-4 space-y-3"
		onsubmit={(event) => {
			event.preventDefault();
			saveEdit();
		}}
	>
		<label class="form-control">
			<span class="mb-1 text-xs text-base-content/50 uppercase">{m.common_name()}</span>
			<input class="input w-full input-sm" bind:value={editName} />
		</label>
		<label class="form-control">
			<span class="mb-1 text-xs text-base-content/50 uppercase">{m.music_sortName()}</span>
			<input class="input w-full input-sm" bind:value={editSortName} placeholder={artist.name} />
		</label>
		<label class="form-control">
			<span class="mb-1 text-xs text-base-content/50 uppercase">{m.common_qualityProfile()}</span>
			<select class="select-bordered select w-full select-sm" bind:value={editQualityProfileId}>
				<option value="" hidden>{data.inheritedProfile.name}</option>
				<option value={data.inheritedProfile.id}>{data.inheritedProfile.name}</option>
				{#each data.qualityProfiles.filter((profile) => profile.id !== data.inheritedProfile.id) as profile (profile.id)}
					<option value={profile.id}>{profile.name}</option>
				{/each}
			</select>
		</label>
		<div class="flex justify-end gap-2 pt-1">
			<button type="button" class="btn btn-ghost btn-sm" onclick={() => (editOpen = false)}>
				{m.action_cancel()}
			</button>
			<button
				type="submit"
				class="btn btn-primary btn-sm"
				disabled={savingEdit || !editName.trim()}
			>
				{#if savingEdit}<LoaderCircle class="h-4 w-4 animate-spin" />{/if}
				{m.action_save()}
			</button>
		</div>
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

<MusicMatchModal
	open={matchOpen}
	kind="artist"
	mediaId={artist.id}
	currentTitle={artist.name}
	onClose={() => (matchOpen = false)}
	onSuccess={async () => {
		await invalidateAll();
	}}
/>

<ConfirmationModal
	open={deleteOpen}
	title={m.music_removeArtist({ name: artist.name })}
	message={m.music_removeArtistConfirm({ name: artist.name })}
	confirmLabel={m.common_delete()}
	confirmVariant="error"
	loading={deleting}
	onConfirm={removeArtist}
	onCancel={() => (deleteOpen = false)}
/>

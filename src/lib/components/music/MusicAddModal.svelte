<script lang="ts">
	import { invalidateAll } from '$app/navigation';
	import { resolvePath } from '#lib/utils/routing.js';
	import { SvelteSet } from 'svelte/reactivity';
	import {
		ChevronLeft,
		EighthNotes,
		Eye,
		ListMusic,
		LoaderCircle,
		Plus,
		Search,
		User
	} from '@lucide/svelte';
	import * as m from '#lib/paraglide/messages.js';
	import { ModalHeader, ModalWrapper } from '#lib/components/ui/modal/index.js';
	import AddMusicForm from '#lib/components/library/AddMusicForm.svelte';
	import { getLibraries, getRootFolders, getScoringProfiles } from '#lib/api/settings.js';
	import {
		addMusicAlbum,
		addMusicArtist,
		bulkAddMusicAlbums,
		getDeezerDiscography,
		searchMusicToAdd
	} from '#lib/api/music.js';
	import { toasts } from '#lib/stores/toast.svelte.js';
	import { getWritableRootFoldersForMediaType } from '#lib/utils/root-folders.js';
	import type { RootFolderWithSpaceAndDefault as RootFolder } from '#lib/types/downloadClient.js';
	import type {
		MusicAddKind,
		MusicAddProvider,
		MusicAddReleases,
		MusicAddRow
	} from '#lib/types/music-add.js';

	/** The library fields this modal reads. */
	type LibraryOption = {
		id: string;
		defaultRootFolderId?: string | null;
		qualityProfileId?: string | null;
		rootFolders?: Array<{ id: string }>;
	};

	/** Albums per bulk request, so a long discography reports progress. */
	const DEEZER_BATCH = 5;

	type Props = {
		open: boolean;
		onClose: () => void;
		libraryId?: string | null;
		/** The library's search-on-add default, the same setting the video add uses. */
		defaultSearchOnAdd?: boolean;
	};

	let { open, onClose, libraryId = null, defaultSearchOnAdd = true }: Props = $props();

	let provider = $state<MusicAddProvider>('deezer');
	let kind = $state<MusicAddKind>('artist');
	let query = $state('');
	let artistFilter = $state('');
	let searching = $state(false);
	let results = $state<MusicAddRow[] | null>(null);
	let searchError = $state<string | null>(null);
	/** A reply for an older provider or tab must not overwrite a newer one. */
	let searchRun = 0;
	const brokenCovers = new SvelteSet<string>();

	/** The row being configured; null while searching. */
	let picked = $state<MusicAddRow | null>(null);
	let submitting = $state(false);
	let progress = $state<string | null>(null);
	let addError = $state<string | null>(null);

	let rootFolders = $state<RootFolder[]>([]);
	let libraries = $state<LibraryOption[]>([]);
	let scoringProfiles = $state<Awaited<ReturnType<typeof getScoringProfiles>>['profiles']>([]);
	let selectedRootFolder = $state('');
	let selectedScoringProfile = $state('');
	let searchOnAdd = $state(true);
	let monitored = $state(true);
	let releases = $state<MusicAddReleases>('albums');

	const musicFolders = $derived(getWritableRootFoldersForMediaType(rootFolders, 'music'));
	const targetLibrary = $derived(
		libraries.find((library) =>
			library.rootFolders?.some((folder) => folder.id === selectedRootFolder)
		)
	);
	/** MusicBrainz can narrow an album or song search to one artist. */
	const showArtistFilter = $derived(provider === 'musicbrainz' && kind !== 'artist');
	const placeholder = $derived(
		kind === 'artist'
			? m.music_artistPlaceholder()
			: kind === 'album'
				? m.music_albumPlaceholder()
				: m.music_songPlaceholder()
	);

	// Every open starts fresh, from the library's own settings.
	$effect(() => {
		if (!open) return;
		picked = null;
		addError = null;
		searchOnAdd = defaultSearchOnAdd;
		monitored = true;
		releases = 'albums';
		void loadOptions();
	});

	async function loadOptions() {
		try {
			const [folders, libraryData, profileData] = await Promise.all([
				getRootFolders(),
				getLibraries({ mediaType: 'music' }),
				getScoringProfiles('music')
			]);
			rootFolders = folders;
			libraries = libraryData.libraries ?? [];
			scoringProfiles = profileData.profiles ?? [];

			const writable = getWritableRootFoldersForMediaType(folders, 'music');
			const current = libraries.find((library) => library.id === libraryId);
			const folder =
				writable.find((entry) => entry.id === current?.defaultRootFolderId) ??
				writable.find((entry) => entry.isDefault) ??
				writable[0];
			selectedRootFolder = folder?.id ?? '';

			const wanted = current?.qualityProfileId ?? profileData.defaultProfileId;
			const profile =
				scoringProfiles.find((entry) => entry.id === wanted) ??
				scoringProfiles.find((entry) => entry.isDefault) ??
				scoringProfiles[0];
			selectedScoringProfile = profile?.id ?? '';
		} catch (err) {
			addError = err instanceof Error ? err.message : m.music_addFailed();
		}
	}

	/** Re-reads the current results so what was just added links to the library. */
	async function refreshResults() {
		const run = searchRun;
		try {
			const body = await searchMusicToAdd({
				provider,
				kind,
				q: query.trim(),
				artist: showArtistFilter ? artistFilter.trim() : undefined
			});
			if (run === searchRun) results = body.results;
		} catch {
			// The add already succeeded; the old results stay up.
		}
	}

	async function search() {
		const q = query.trim();
		const run = ++searchRun;
		searchError = null;
		if (!q) {
			results = null;
			searching = false;
			return;
		}
		searching = true;
		results = null;
		try {
			const body = await searchMusicToAdd({
				provider,
				kind,
				q,
				artist: showArtistFilter ? artistFilter.trim() : undefined
			});
			if (run === searchRun) results = body.results;
		} catch (err) {
			if (run === searchRun) {
				searchError = err instanceof Error ? err.message : m.music_addSearchFailed();
			}
		} finally {
			if (run === searchRun) searching = false;
		}
	}

	function setProvider(next: MusicAddProvider) {
		if (provider === next) return;
		provider = next;
		void search();
	}

	function setKind(next: MusicAddKind) {
		if (kind === next) return;
		kind = next;
		void search();
	}

	function pick(row: MusicAddRow) {
		addError = null;
		picked = row;
	}

	function close() {
		if (!submitting) onClose();
	}

	/** MusicBrainz writes a discography in server-side batches of 25. */
	async function addMusicBrainzArtist(row: MusicAddRow): Promise<number> {
		let added = 0;
		for (let batch = 0; batch < 12; batch += 1) {
			const result = await addMusicArtist({
				artist: { mbid: row.artistMbid!, name: row.title, sortName: row.sortName },
				limit: 25,
				primaryTypes:
					releases === 'albums'
						? ['Album']
						: releases === 'albumsEps'
							? ['Album', 'EP']
							: ['Album', 'EP', 'Single'],
				...addOptions()
			});
			added += result.added ?? 0;
			if (!result.remaining) break;
			progress = m.music_addingArtist({
				artist: row.title,
				added,
				remaining: result.remaining
			});
		}
		return added;
	}

	async function addDeezerArtist(row: MusicAddRow) {
		const { albumIds } = await getDeezerDiscography(row.deezerArtistId!, releases);
		let added = 0;
		let failed = 0;
		for (let index = 0; index < albumIds.length; index += DEEZER_BATCH) {
			progress = m.music_addProgress({ done: index + 1, total: albumIds.length });
			const result = await bulkAddMusicAlbums({
				items: albumIds.slice(index, index + DEEZER_BATCH).map((id) => ({ deezerAlbumId: id })),
				...addOptions()
			});
			added += result.added;
			failed += result.errors.length;
		}
		return { found: albumIds.length, added, failed };
	}

	function addOptions() {
		return {
			libraryId: targetLibrary?.id ?? libraryId,
			rootFolderId: selectedRootFolder,
			qualityProfileId: selectedScoringProfile || null,
			monitored,
			searchOnAdd
		};
	}

	async function add() {
		const row = picked;
		if (!row || submitting || !selectedRootFolder) return;
		submitting = true;
		addError = null;
		progress = null;
		const description = searchOnAdd ? m.music_addSearching() : undefined;
		try {
			if (row.kind === 'artist') {
				if (row.deezerArtistId) {
					const { found, added, failed } = await addDeezerArtist(row);
					if (found === 0) {
						addError = m.music_addNoReleases();
						return;
					}
					toasts.success(m.music_addedCount({ count: added, artist: row.title }), { description });
					if (failed > 0) toasts.warning(m.music_addSomeFailed({ count: failed }));
				} else {
					const added = await addMusicBrainzArtist(row);
					toasts.success(m.music_addedCount({ count: added, artist: row.title }), { description });
				}
			} else {
				const result = await addMusicAlbum({
					releaseGroupMbid: row.releaseGroupMbid ?? undefined,
					deezerAlbumId: row.deezerAlbumId ?? undefined,
					...addOptions()
				});
				const title = result.album?.title ?? row.albumTitle ?? row.title;
				const action = { label: m.action_view(), href: `/library/music/${result.albumId}` };
				if (!result.created) {
					toasts.info(m.music_alreadyInLibrary({ title }), { action });
				} else if (result.album?.searchWarning) {
					toasts.warning(m.music_addedAlbum({ title }), {
						description: result.album.searchWarning,
						action
					});
				} else {
					toasts.success(m.music_addedAlbum({ title }), { description, action });
				}
			}
			// Back to the results, so the next one can be added without searching again.
			picked = null;
			await Promise.all([refreshResults(), invalidateAll()]);
		} catch (err) {
			addError = err instanceof Error ? err.message : m.music_addFailed();
		} finally {
			submitting = false;
			progress = null;
		}
	}
</script>

<ModalWrapper {open} onClose={close} maxWidth="2xl" labelledBy="music-add-title">
	<span id="music-add-title" class="sr-only">{m.music_addMusic()}</span>
	<ModalHeader title={m.music_addMusic()} onClose={close} />

	{#if picked}
		<AddMusicForm
			kind={picked.kind === 'artist' ? 'artist' : 'album'}
			title={picked.kind === 'song' ? (picked.albumTitle ?? picked.title) : picked.title}
			subtitle={picked.subtitle}
			coverUrl={picked.imageUrl && !brokenCovers.has(picked.imageUrl) ? picked.imageUrl : null}
			rootFolders={musicFolders}
			{scoringProfiles}
			bind:selectedRootFolder
			bind:selectedScoringProfile
			bind:searchOnAdd
			bind:monitored
			error={addError}
		/>

		{#if picked.kind === 'song'}
			<p class="mt-2 text-sm text-base-content/70">
				{m.music_addSongNote({ song: picked.title })}
			</p>
		{/if}

		{#if picked.kind === 'artist'}
			<label class="form-control mt-4 block min-w-0" for="music-add-releases">
				<span class="label-text mb-1 flex items-center gap-2 font-medium">
					<ListMusic class="h-4 w-4 shrink-0" />
					{m.music_releasesLabel()}
				</span>
				<select
					id="music-add-releases"
					class="select-bordered select w-full"
					bind:value={releases}
					disabled={submitting}
				>
					<option value="albums">{m.music_releasesAlbums()}</option>
					<option value="albumsEps">{m.music_releasesAlbumsEps()}</option>
					<option value="all">{m.music_releasesAll()}</option>
				</select>
			</label>
		{/if}

		{#if progress}
			<p class="mt-3 text-sm text-base-content/70" role="status">{progress}</p>
		{/if}

		<div class="modal-action mt-6 flex-wrap gap-2 border-t border-base-300 pt-4">
			<button
				type="button"
				class="btn mr-auto gap-1 btn-ghost"
				disabled={submitting}
				onclick={() => (picked = null)}
			>
				<ChevronLeft class="h-4 w-4" />
				{m.action_back()}
			</button>
			<button type="button" class="btn btn-ghost" disabled={submitting} onclick={close}>
				{m.action_cancel()}
			</button>
			<button
				type="button"
				class="btn gap-2 btn-primary"
				disabled={submitting || !selectedRootFolder}
				onclick={add}
			>
				{#if submitting}
					<LoaderCircle class="h-4 w-4 animate-spin" />
				{:else}
					<Plus class="h-4 w-4" />
				{/if}
				{picked.kind === 'artist' ? m.music_addArtist() : m.music_add()}
			</button>
		</div>
	{:else}
		<div class="space-y-4">
			<div>
				<span class="mb-1 block text-sm font-medium">{m.music_addProvider()}</span>
				<div class="join w-full" role="group" aria-label={m.music_addProvider()}>
					{#each [['deezer', 'Deezer'], ['musicbrainz', 'MusicBrainz']] as const as [value, label] (value)}
						<button
							type="button"
							class="btn join-item flex-1 btn-sm {provider === value ? 'btn-primary' : ''}"
							aria-pressed={provider === value}
							onclick={() => setProvider(value)}
						>
							{label}
						</button>
					{/each}
				</div>
				<p class="mt-1 text-xs text-base-content/60">
					{provider === 'deezer' ? m.music_providerDeezerHint() : m.music_providerMusicBrainzHint()}
				</p>
			</div>

			<div role="tablist" class="tabs-box tabs w-fit tabs-sm">
				{#each [['artist', m.music_tabArtist()], ['album', m.music_tabAlbum()], ['song', m.music_tabSong()]] as [value, label] (value)}
					<button
						type="button"
						role="tab"
						class="tab {kind === value ? 'tab-active' : ''}"
						aria-selected={kind === value}
						onclick={() => setKind(value as MusicAddKind)}
					>
						{label}
					</button>
				{/each}
			</div>

			<form
				class="space-y-2"
				onsubmit={(event) => {
					event.preventDefault();
					void search();
				}}
			>
				<div class="join w-full">
					<input
						class="input-bordered input join-item w-full"
						bind:value={query}
						{placeholder}
						aria-label={placeholder}
					/>
					<button
						class="btn join-item gap-2 btn-primary"
						type="submit"
						disabled={!query.trim() || searching}
					>
						{#if searching}
							<LoaderCircle class="h-4 w-4 animate-spin" />
						{:else}
							<Search class="h-4 w-4" />
						{/if}
						<span class="hidden sm:inline">{m.music_search()}</span>
					</button>
				</div>
				{#if showArtistFilter}
					<input
						class="input-bordered input w-full input-sm"
						bind:value={artistFilter}
						placeholder={m.music_addArtistFilter()}
						aria-label={m.music_addArtistFilter()}
					/>
				{/if}
			</form>

			{#if searchError}
				<div class="alert text-sm alert-error"><span>{searchError}</span></div>
			{/if}

			{#if searching}
				<div class="flex justify-center py-8">
					<LoaderCircle class="h-6 w-6 animate-spin text-base-content/40" />
				</div>
			{:else if results && results.length > 0}
				<ul class="max-h-96 divide-y divide-base-content/10 overflow-y-auto">
					{#each results as row (row.key)}
						<li class="flex items-center gap-3 py-2">
							{#if row.imageUrl && !brokenCovers.has(row.imageUrl)}
								<img
									src={row.imageUrl}
									alt=""
									loading="lazy"
									class="h-12 w-12 shrink-0 object-cover {row.kind === 'artist'
										? 'rounded-full'
										: 'rounded-md'}"
									onerror={() => brokenCovers.add(row.imageUrl!)}
								/>
							{:else}
								<div
									class="flex h-12 w-12 shrink-0 items-center justify-center bg-base-300 {row.kind ===
									'artist'
										? 'rounded-full'
										: 'rounded-md'}"
								>
									{#if row.kind === 'artist'}
										<User class="h-5 w-5 text-base-content/30" />
									{:else}
										<EighthNotes class="h-5 w-5 text-base-content/30" />
									{/if}
								</div>
							{/if}
							<div class="min-w-0 flex-1">
								<div class="truncate text-sm font-medium">
									{row.title}
									{#if row.year}
										<span class="font-normal text-base-content/50">({row.year})</span>
									{/if}
								</div>
								<div class="truncate text-xs text-base-content/60">
									{[row.subtitle, row.kind === 'song' ? row.albumTitle : null]
										.filter(Boolean)
										.join(' · ')}
								</div>
							</div>
							{#if row.libraryItemId}
								<span class="badge shrink-0 badge-ghost badge-sm">
									{m.library_import_inLibrary()}
								</span>
								<a
									class="btn shrink-0 gap-1 btn-sm"
									href={row.kind === 'artist'
										? resolvePath(`/library/music/artist/${row.libraryItemId}`)
										: resolvePath(`/library/music/${row.libraryItemId}`)}
									onclick={close}
								>
									<Eye class="h-4 w-4" />
									{m.action_view()}
								</a>
							{:else if row.kind === 'song' && !row.releaseGroupMbid && !row.deezerAlbumId}
								<span class="text-xs text-base-content/40">{m.music_noAlbumForSong()}</span>
							{:else}
								<button type="button" class="btn shrink-0 gap-1 btn-sm" onclick={() => pick(row)}>
									<Plus class="h-4 w-4" />
									{m.music_add()}
								</button>
							{/if}
						</li>
					{/each}
				</ul>
			{:else if !searchError}
				<div class="rounded-box border border-dashed border-base-content/20 py-8 text-center">
					<p class="text-sm text-base-content/60">
						{results ? m.music_noResults() : m.music_addMusicHint()}
					</p>
				</div>
			{/if}
		</div>
	{/if}
</ModalWrapper>

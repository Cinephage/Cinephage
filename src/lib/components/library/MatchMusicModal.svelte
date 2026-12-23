<script lang="ts">
	import { untrack } from 'svelte';
	import * as m from '#lib/paraglide/messages.js';
	import { X, Music, Loader2 } from '@lucide/svelte';
	import { toasts } from '#lib/stores/toast.svelte.js';
	import ModalWrapper from '#lib/components/ui/modal/ModalWrapper.svelte';
	import MatchSearchField from '#lib/components/library/match/MatchSearchField.svelte';
	import {
		batchUnmatchedMatch,
		searchMusicMatches,
		listUnmatchedMusicTracks,
		type CandidateTrack
	} from '#lib/api/library.js';
	import { getFileName } from '#lib/utils/format.js';
	import type { MatchResult } from '#lib/components/library/import/types.js';
	import type { UnmatchedFile } from '#lib/types/unmatched.js';

	interface Props {
		/** The unmatched music rows to link to one album or artist. */
		files: UnmatchedFile[];
		onClose: () => void;
		onSuccess: () => void;
	}

	let { files, onClose, onSuccess }: Props = $props();

	const first = $derived(files[0]);

	let query = $state(untrack(() => files[0]?.parsedTitle ?? files[0]?.parsedArtist ?? ''));
	let results = $state<MatchResult[]>([]);
	let searching = $state(false);
	let matching = $state(false);
	let selected = $state<MatchResult | null>(null);
	let tracks = $state<CandidateTrack[]>([]);
	let loadingTracks = $state(false);
	/** `disc:track` per file id; empty leaves the file to its tags. */
	let picks = $state<Record<string, string>>({});
	// Only the newest search may write its answer.
	let latest = 0;

	async function search() {
		const term = query.trim();
		const request = ++latest;
		if (!term) {
			results = [];
			searching = false;
			return;
		}
		searching = true;
		try {
			const response = await searchMusicMatches(term);
			if (request !== latest) return;
			// Files are linked to an album; a bare artist has no tracklist to take them.
			results = (response.results as MatchResult[]).filter(
				(match) => match.musicId?.kind === 'album' || match.musicId?.kind === 'newAlbum'
			);
		} catch {
			if (request === latest) toasts.error(m.library_matchFolder_searchFailed());
		} finally {
			if (request === latest) searching = false;
		}
	}

	$effect(() => {
		void query;
		const timer = setTimeout(() => untrack(search), 400);
		return () => clearTimeout(timer);
	});

	async function pick(match: MatchResult) {
		if (!match.musicId) return;
		selected = match;
		tracks = [];
		picks = {};
		loadingTracks = true;
		try {
			const response = await listUnmatchedMusicTracks(match.musicId);
			if (selected === match) tracks = response.tracks;
		} catch {
			// Without a tracklist the files can still be matched by their tags.
		} finally {
			if (selected === match) loadingTracks = false;
		}
	}

	async function confirm() {
		if (!selected?.musicId) return;
		matching = true;
		try {
			const trackMapping = Object.fromEntries(
				Object.entries(picks)
					.filter(([, value]) => value)
					.map(([fileId, value]) => {
						const [discNumber, trackNumber] = value.split(':').map(Number);
						return [fileId, { discNumber, trackNumber }];
					})
			);

			const response = (await batchUnmatchedMatch({
				fileIds: files.map((file) => file.id),
				mediaType: 'music',
				musicId: selected.musicId,
				trackMapping
			})) as unknown as { success: boolean; error?: string };

			if (response.success) {
				onSuccess();
			} else {
				toasts.error(m.library_matchFile_failedToMatch(), { description: response.error });
			}
		} catch (error) {
			toasts.error(m.library_matchFile_errorMatching(), {
				description: error instanceof Error ? error.message : undefined
			});
		} finally {
			matching = false;
		}
	}
</script>

<ModalWrapper open {onClose} maxWidth="2xl" labelledBy="match-music-modal-title">
	<div class="mb-4 flex items-center justify-between gap-2">
		<div class="flex items-center gap-2">
			<Music class="h-5 w-5 text-accent" />
			<h3 id="match-music-modal-title" class="text-lg font-bold">
				{m.unmatched_music_matchTitle()}
			</h3>
		</div>
		<button
			class="btn btn-circle shrink-0 btn-ghost btn-sm"
			onclick={onClose}
			aria-label={m.action_close()}
		>
			<X class="h-4 w-4" />
		</button>
	</div>

	{#if first}
		<div class="rounded-lg bg-base-200 p-3">
			<p class="truncate font-medium" title={first.path}>{getFileName(first.path)}</p>
			{#if first.parsedArtist}
				<p class="truncate text-sm text-base-content/70">{first.parsedArtist}</p>
			{/if}
		</div>
	{/if}

	{#if selected}
		<div class="mt-4 flex items-center justify-between gap-3 rounded-lg bg-base-200 p-3">
			<div class="min-w-0">
				<p class="truncate font-medium">{selected.title}</p>
				<p class="truncate text-sm text-base-content/70">{selected.artistName}</p>
			</div>
			<button class="btn btn-ghost btn-sm" disabled={matching} onclick={() => (selected = null)}>
				{m.action_change()}
			</button>
		</div>
		{#if selected.inLibrary && selected.hasFile}
			<p class="mt-2 text-sm text-warning">{m.unmatched_music_moveNotice()}</p>
		{/if}

		<ul class="mt-3 max-h-72 space-y-2 overflow-y-auto">
			{#each files as file (file.id)}
				<li class="flex flex-col gap-1 sm:flex-row sm:items-center sm:gap-3">
					<span class="min-w-0 flex-1 truncate text-sm" title={file.path}>
						{getFileName(file.path)}
					</span>
					{#if loadingTracks}
						<Loader2 class="h-4 w-4 animate-spin" />
					{:else if tracks.length > 0}
						<select
							class="select-bordered select w-full select-sm sm:w-64 cursor-pointer"
							aria-label={getFileName(file.path)}
							bind:value={picks[file.id]}
						>
							<option value={undefined}>{m.unmatched_music_trackAuto()}</option>
							{#each tracks as track (`${track.discNumber}:${track.trackNumber}`)}
								<option value={`${track.discNumber}:${track.trackNumber}`}>
									{track.discNumber}-{String(track.trackNumber).padStart(2, '0')}
									{track.title}
								</option>
							{/each}
						</select>
					{/if}
				</li>
			{/each}
		</ul>

		<div class="mt-4 flex justify-end">
			<button class="btn btn-primary" disabled={matching || loadingTracks} onclick={confirm}>
				{#if matching}
					<Loader2 class="h-4 w-4 animate-spin" />
				{/if}
				{m.library_matchFolder_matchFiles({ count: files.length })}
			</button>
		</div>
	{:else}
		<MatchSearchField
			bind:value={query}
			placeholder={m.unmatched_music_searchPlaceholder()}
			{searching}
			onEnter={search}
			class="mt-4"
		/>

		{#if results.length > 0}
			<ul class="mt-3 max-h-80 space-y-1 overflow-y-auto">
				{#each results as match (JSON.stringify(match.musicId))}
					<li>
						<button
							class="flex w-full items-center gap-3 cursor-pointer rounded-lg p-2 text-left hover:bg-base-200"
							onclick={() => pick(match)}
						>
							<div
								class="relative flex h-12 w-12 shrink-0 items-center justify-center overflow-hidden rounded bg-base-300"
							>
								<Music class="h-5 w-5 text-base-content/30" />
								{#if match.coverUrl}
									<img
										src={match.coverUrl}
										alt=""
										class="absolute inset-0 h-full w-full object-cover"
									/>
								{/if}
							</div>
							<div class="min-w-0 flex-1">
								<p class="truncate font-medium">{match.title}</p>
								<p class="truncate text-sm text-base-content/70">
									{[match.artistName, match.year].filter(Boolean).join(' · ')}
								</p>
							</div>
							{#if match.inLibrary}
								<span class="badge shrink-0 badge-sm badge-success">
									{m.unmatched_music_inLibrary()}
								</span>
							{/if}
						</button>
					</li>
				{/each}
			</ul>
		{:else if query.trim() && !searching}
			<p class="mt-4 py-8 text-center text-base-content/50">{m.common_noResults()}</p>
		{/if}
	{/if}
</ModalWrapper>

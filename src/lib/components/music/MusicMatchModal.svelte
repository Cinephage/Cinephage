<script lang="ts">
	import { withBase } from '#lib/paths.js';
	import { AlertTriangle, ArrowLeft, Check, EighthNotes, Loader2, User, X } from '@lucide/svelte';
	import * as m from '#lib/paraglide/messages.js';
	import { resolvePath } from '#lib/utils/routing.js';
	import { toasts } from '#lib/stores/toast.svelte.js';
	import ModalWrapper from '#lib/components/ui/modal/ModalWrapper.svelte';
	import MatchSearchField from '#lib/components/library/match/MatchSearchField.svelte';
	import { SvelteURLSearchParams } from 'svelte/reactivity';

	interface ArtistHit {
		mbid: string;
		name: string;
		sortName?: string | null;
		disambiguation?: string | null;
		type?: string | null;
		country?: string | null;
		/** How many of the library's albums this artist released; null when unknown. */
		owned: number | null;
		ownedTotal: number;
		/** Another library artist already holds this id. */
		taken: boolean;
	}

	interface Preview {
		conflict: { id: string; title: string } | null;
		currentTracks: number;
		nextTracks: number;
		playable: number;
		mismatched: string[];
	}

	interface AlbumHit {
		mbid: string;
		title: string;
		primaryType?: string | null;
		firstReleaseDate?: string | null;
		year?: number | null;
		artist?: { name?: string | null } | null;
	}

	interface Props {
		open: boolean;
		kind: 'artist' | 'album';
		mediaId: string;
		currentTitle: string;
		/** The album's artist, used to narrow a release-group search. */
		artistName?: string | null;
		onClose: () => void;
		onSuccess: () => void;
	}

	let {
		open,
		kind,
		mediaId,
		currentTitle,
		artistName = null,
		onClose,
		onSuccess
	}: Props = $props();

	let query = $state('');
	let results = $state<Array<ArtistHit | AlbumHit>>([]);
	let selected = $state<ArtistHit | AlbumHit | null>(null);
	let searching = $state(false);
	let submitting = $state(false);
	let error = $state<string | null>(null);
	let requestId = 0;
	let preview = $state<Preview | null>(null);
	let accepted = $state(false);

	const blocked = $derived(
		kind === 'album' &&
			(!preview || !!preview.conflict || (preview.mismatched.length > 0 && !accepted))
	);
	const linkable = (hit: ArtistHit) => !hit.taken && (hit.owned ?? 0) > 0;

	// Reset to a fresh search every time the modal opens.
	$effect(() => {
		if (!open) return;
		query = currentTitle;
		results = [];
		selected = null;
		error = null;
		submitting = false;
	});

	$effect(() => {
		if (!open) return;
		const needle = query.trim();
		if (!needle) {
			results = [];
			searching = false;
			return;
		}
		const id = ++requestId;
		searching = true;
		const timer = setTimeout(async () => {
			const params = new SvelteURLSearchParams({ q: needle });
			if (kind === 'album') params.set('type', 'album');
			if (kind === 'album' && artistName) params.set('artist', artistName);
			const path = kind === 'artist' ? `/api/music/artists/${mediaId}/link` : '/api/music/search';
			try {
				const response = await fetch(withBase(`${path}?${params.toString()}`));
				const body = (await response.json().catch(() => ({}))) as {
					results?: Array<ArtistHit | AlbumHit>;
					error?: string;
				};
				if (!response.ok) throw new Error(body.error ?? m.discover_searchFailed());
				if (id !== requestId) return;
				results = body.results ?? [];
			} catch (err) {
				if (id !== requestId) return;
				error = err instanceof Error ? err.message : m.discover_searchFailed();
				results = [];
			} finally {
				if (id === requestId) searching = false;
			}
		}, 350);
		return () => clearTimeout(timer);
	});

	function label(hit: ArtistHit | AlbumHit): string {
		return 'name' in hit ? hit.name : hit.title;
	}

	function detail(hit: ArtistHit | AlbumHit): string {
		if ('name' in hit) {
			return [hit.disambiguation, hit.type, hit.country].filter(Boolean).join(' · ');
		}
		return [hit.artist?.name, hit.primaryType, hit.firstReleaseDate ?? hit.year]
			.filter(Boolean)
			.join(' · ');
	}

	async function selectResult(hit: ArtistHit | AlbumHit) {
		selected = hit;
		preview = null;
		accepted = false;
		error = null;
		if (kind !== 'album') return;
		try {
			const response = await fetch(
				withBase(`/api/music/albums/${mediaId}/rematch?mbid=${hit.mbid}`)
			);
			const body = (await response.json().catch(() => ({}))) as Preview & { error?: string };
			if (!response.ok) throw new Error(body.error ?? m.music_changeMatch_previewFailed());
			if (selected?.mbid === hit.mbid) preview = body;
		} catch (err) {
			error = err instanceof Error ? err.message : m.music_changeMatch_previewFailed();
		}
	}

	function backToSearch() {
		selected = null;
	}

	async function confirm() {
		if (!selected || submitting || blocked) return;
		submitting = true;
		error = null;
		try {
			const response = await fetch(
				withBase(
					`/api/music/${kind === 'artist' ? `artists/${mediaId}/link` : `albums/${mediaId}/rematch`}`
				),
				{
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify({ mbid: selected.mbid })
				}
			);
			const body = (await response.json().catch(() => ({}))) as {
				error?: string;
			};
			if (!response.ok) throw new Error(body.error ?? m.errors_changeMatch());

			toasts.success(
				kind === 'artist'
					? m.music_linkSuccess({ name: label(selected) })
					: m.music_changeMatch_albumSuccess({ title: label(selected) })
			);
			onSuccess();
			onClose();
		} catch (err) {
			error = err instanceof Error ? err.message : m.errors_changeMatch();
		} finally {
			submitting = false;
		}
	}

	function close() {
		onClose();
	}
</script>

<ModalWrapper {open} onClose={close} maxWidth="2xl" labelledBy="music-match-modal-title">
	<div class="mb-4 flex items-center justify-between gap-2">
		<h3 id="music-match-modal-title" class="text-lg font-bold">
			{kind === 'artist' ? m.music_linkMusicBrainz() : m.music_changeMatch_albumTitle()}
		</h3>
		<button
			class="btn btn-circle shrink-0 btn-ghost btn-sm"
			onclick={close}
			aria-label={m.action_close()}
		>
			<X class="h-4 w-4" />
		</button>
	</div>

	{#if selected}
		<!-- Confirmation step -->
		<div class="flex items-center gap-3 rounded-lg bg-base-200 p-4">
			<div
				class="flex h-20 w-14 shrink-0 items-center justify-center overflow-hidden rounded bg-base-300"
			>
				{#if kind === 'artist'}
					<User class="h-6 w-6 text-base-content/30" />
				{:else}
					<EighthNotes class="h-6 w-6 text-base-content/30" />
				{/if}
			</div>
			<div class="min-w-0 flex-1">
				<p class="text-sm text-base-content/60">{currentTitle}</p>
				<p class="font-semibold">{label(selected)}</p>
				<p class="text-sm text-base-content/60">{detail(selected)}</p>
			</div>
		</div>

		<div class="mt-4 flex gap-2 rounded-lg bg-warning/10 p-4 text-sm text-warning-content">
			<AlertTriangle class="h-5 w-5 shrink-0 text-warning" />
			<p>
				{kind === 'artist' ? m.music_linkWarning() : m.music_changeMatch_albumWarning()}
			</p>
		</div>

		{#if kind === 'album' && !preview && !error}
			<p class="mt-3 flex items-center gap-2 text-sm text-base-content/60">
				<Loader2 class="h-4 w-4 animate-spin" />
				{m.common_loading()}
			</p>
		{:else if preview}
			<div class="mt-3 text-sm">
				<p>
					{m.music_changeMatch_trackCounts({
						current: preview.currentTracks,
						next: preview.nextTracks
					})}
				</p>
				{#if preview.conflict}
					<div class="mt-2 alert py-2 alert-error">
						<span>{m.music_changeMatch_conflict({ title: preview.conflict.title })}</span>
						<a class="link" href={resolvePath(`/library/music/${preview.conflict.id}`)}>
							{m.hero_viewInLibrary()}
						</a>
					</div>
				{:else if preview.mismatched.length > 0}
					<p class="mt-2 text-warning">
						{m.music_changeMatch_mismatched({
							count: preview.mismatched.length,
							total: preview.playable
						})}
					</p>
					<ul class="mt-1 max-h-32 list-disc overflow-y-auto pl-5 text-base-content/70">
						{#each preview.mismatched as title, index (index)}
							<li>{title}</li>
						{/each}
					</ul>
					<label class="mt-2 flex cursor-pointer items-center gap-2">
						<input type="checkbox" class="checkbox checkbox-sm" bind:checked={accepted} />
						{m.music_changeMatch_acceptMismatch()}
					</label>
				{:else if preview.playable > 0}
					<p class="mt-2 text-success">{m.music_changeMatch_allKept()}</p>
				{/if}
			</div>
		{/if}

		{#if error}
			<div class="mt-3 alert py-2 text-sm alert-error">{error}</div>
		{/if}

		<div class="mt-4 flex gap-2">
			<button class="btn gap-1.5 btn-ghost" onclick={backToSearch} disabled={submitting}>
				<ArrowLeft class="h-4 w-4" />
				{m.action_back()}
			</button>
			<button
				class="btn flex-1 gap-1.5 btn-primary"
				onclick={confirm}
				disabled={submitting || blocked}
			>
				{#if submitting}
					<Loader2 class="h-4 w-4 animate-spin" />
				{:else}
					<Check class="h-4 w-4" />
				{/if}
				{m.music_changeMatch_confirm()}
			</button>
		</div>
	{:else}
		<!-- Search step -->
		{#if kind === 'artist'}
			<p class="mt-1 text-sm text-base-content/70">{m.music_linkIntro({ name: currentTitle })}</p>
		{:else}
			<p class="mt-1 text-sm text-base-content/70">
				{m.music_changeMatch_currentMatch_prefix()}
				<strong class="font-semibold text-base-content">{currentTitle}</strong>
				{m.music_changeMatch_currentMatch_suffix()}
			</p>
		{/if}

		<MatchSearchField
			bind:value={query}
			placeholder={kind === 'artist'
				? m.music_changeMatch_artistPlaceholder()
				: m.music_changeMatch_albumPlaceholder()}
			{searching}
			onEnter={() => {}}
			class="mt-4"
		/>

		{#if error}
			<div class="mt-3 alert py-2 text-sm alert-error">{error}</div>
		{/if}

		<div class="mt-3 max-h-80 space-y-1 overflow-y-auto">
			{#each results as hit (hit.mbid)}
				<button
					type="button"
					class="group flex w-full cursor-pointer items-center gap-3 rounded-lg p-2 text-left transition-colors hover:bg-base-300 disabled:cursor-not-allowed disabled:opacity-50"
					disabled={'name' in hit && !linkable(hit)}
					onclick={() => selectResult(hit)}
				>
					<div
						class="flex h-16 w-12 shrink-0 items-center justify-center overflow-hidden rounded bg-base-300"
					>
						{#if kind === 'artist'}
							<User class="h-6 w-6 text-base-content/30" />
						{:else}
							<EighthNotes class="h-6 w-6 text-base-content/30" />
						{/if}
					</div>
					<div class="min-w-0 flex-1">
						<p class="font-medium wrap-break-word sm:truncate">{label(hit)}</p>
						<p class="text-sm text-base-content/60">{detail(hit)}</p>
						{#if 'name' in hit}
							<p class="text-xs text-base-content/60">
								{hit.taken
									? m.music_linkTaken()
									: hit.owned === null
										? m.music_linkUnchecked()
										: m.music_linkOverlap({ owned: hit.owned, total: hit.ownedTotal })}
							</p>
						{/if}
					</div>
				</button>
			{:else}
				{@render empty()}
			{/each}
		</div>
	{/if}
</ModalWrapper>

{#snippet empty()}
	<p class="py-8 text-center text-sm text-base-content/60">
		{searching
			? kind === 'artist'
				? m.music_linkSearching()
				: m.music_changeMatch_searching()
			: query.trim()
				? m.music_changeMatch_noResults()
				: m.music_changeMatch_prompt()}
	</p>
{/snippet}

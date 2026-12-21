<script lang="ts">
	import { withBase } from '#lib/paths.js';
	import { AlertTriangle, ArrowLeft, Check, EighthNotes, Loader2, User, X } from '@lucide/svelte';
	import * as m from '#lib/paraglide/messages.js';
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
			const params = new SvelteURLSearchParams({ type: kind, q: needle });
			if (kind === 'album' && artistName) params.set('artist', artistName);
			try {
				const response = await fetch(withBase(`/api/music/search?${params.toString()}`));
				const body = (await response.json().catch(() => ({}))) as {
					results?: Array<ArtistHit | AlbumHit>;
					error?: string;
				};
				if (!response.ok) throw new Error(body.error ?? 'Search failed');
				if (id !== requestId) return;
				results = body.results ?? [];
			} catch (err) {
				if (id !== requestId) return;
				error = err instanceof Error ? err.message : 'Search failed';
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

	function selectResult(hit: ArtistHit | AlbumHit) {
		selected = hit;
	}

	function backToSearch() {
		selected = null;
	}

	async function confirm() {
		if (!selected || submitting) return;
		submitting = true;
		error = null;
		try {
			const response = await fetch(
				withBase(`/api/music/${kind === 'artist' ? 'artists' : 'albums'}/${mediaId}/rematch`),
				{
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify({ mbid: selected.mbid })
				}
			);
			const body = (await response.json().catch(() => ({}))) as {
				error?: string;
				albums?: number;
			};
			if (!response.ok) throw new Error(body.error ?? 'Could not change the match');

			toasts.success(
				kind === 'artist'
					? m.music_changeMatch_artistSuccess({ name: label(selected) })
					: m.music_changeMatch_albumSuccess({ title: label(selected) }),
				kind === 'artist' && body.albums
					? { description: m.music_changeMatch_albumsKept({ count: body.albums }) }
					: undefined
			);
			onSuccess();
			onClose();
		} catch (err) {
			error = err instanceof Error ? err.message : 'Could not change the match';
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
			{kind === 'artist' ? m.music_changeMatch_artistTitle() : m.music_changeMatch_albumTitle()}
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
				<p class="text-sm text-base-content/50">{currentTitle}</p>
				<p class="font-semibold">{label(selected)}</p>
				<p class="text-sm text-base-content/60">{detail(selected)}</p>
			</div>
		</div>

		<div class="mt-4 flex gap-2 rounded-lg bg-warning/10 p-4 text-sm text-warning-content">
			<AlertTriangle class="h-5 w-5 shrink-0 text-warning" />
			<p>
				{kind === 'artist'
					? m.music_changeMatch_artistWarning()
					: m.music_changeMatch_albumWarning()}
			</p>
		</div>

		{#if error}
			<div class="mt-3 alert py-2 text-sm alert-error">{error}</div>
		{/if}

		<div class="mt-4 flex gap-2">
			<button class="btn gap-1.5 btn-ghost" onclick={backToSearch} disabled={submitting}>
				<ArrowLeft class="h-4 w-4" />
				{m.action_back()}
			</button>
			<button class="btn flex-1 gap-1.5 btn-primary" onclick={confirm} disabled={submitting}>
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
		<p class="mt-1 text-sm text-base-content/70">
			{m.music_changeMatch_currentMatch_prefix()}
			<strong class="font-semibold text-base-content">{currentTitle}</strong>
			{m.music_changeMatch_currentMatch_suffix()}
		</p>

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
					class="group flex w-full cursor-pointer items-center gap-3 rounded-lg p-2 text-left transition-colors hover:bg-base-300"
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
					</div>
				</button>
			{:else}
				{@render empty()}
			{/each}
		</div>
	{/if}
</ModalWrapper>

{#snippet empty()}
	<p class="py-8 text-center text-sm text-base-content/50">
		{searching
			? m.music_changeMatch_searching()
			: query.trim()
				? m.music_changeMatch_noResults()
				: m.music_changeMatch_prompt()}
	</p>
{/snippet}

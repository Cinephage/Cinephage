<script lang="ts">
	import * as m from '#lib/paraglide/messages.js';
	import { Clapperboard, EighthNotes, X, Check } from '@lucide/svelte';
	import { toasts } from '#lib/stores/toast.svelte.js';
	import { listRequests, cancelRequest, type MediaRequest } from '#lib/api/requests.js';
	import RequestModal from './RequestModal.svelte';
	import RequestStatusBadge from './RequestStatusBadge.svelte';

	interface Props {
		/** Discover pages use 'tv'; the request API uses 'series'. */
		mediaType: 'movie' | 'tv' | 'music';
		/** TMDB id for movie/tv; the release-group id for music. */
		tmdbId?: number;
		mbid?: string;
		/** Stands in for `mbid` on a Deezer page. */
		deezerAlbumId?: string;
		title: string;
		year?: number | null;
		posterPath?: string | null;
		coverUrl?: string | null;
		/**
		 * Set for a title that is in the library: whether something of it can
		 * still be requested, also beside an earlier request's status.
		 */
		requestable?: boolean;
		onChange?: () => void;
	}

	let {
		mediaType,
		tmdbId,
		mbid,
		deezerAlbumId,
		title,
		year,
		posterPath,
		coverUrl,
		requestable,
		onChange
	}: Props = $props();

	let showModal = $state(false);
	let ownRequests = $state<MediaRequest[]>([]);
	let loaded = $state(false);
	let cancelling = $state(false);

	const isMusic = $derived(mediaType === 'music');
	const requestMediaType = $derived(
		mediaType === 'music' ? 'music' : mediaType === 'tv' ? 'series' : 'movie'
	);
	const identity = $derived(isMusic ? (mbid ?? deezerAlbumId ?? '') : String(tmdbId ?? ''));

	// The live one wins; otherwise show the newest request so the user still
	// sees where theirs stands (declined/expired keep the request action).
	let activeRequest = $derived(
		ownRequests.find(
			(r) => r.status === 'pending' || r.status === 'approved' || r.status === 'awaiting_target'
		) ?? ownRequests.find((r) => r.status === 'failed')
	);
	let fulfilledRequest = $derived(ownRequests.find((r) => r.status === 'fulfilled'));
	// Beside "request more", a later refusal makes an earlier fulfilment old news.
	let outdated = $derived(requestable === true && ownRequests[0]?.status === 'declined');

	async function load(media: 'movie' | 'series' | 'music', id: string) {
		// An album request is filed under the id of the provider it was made from.
		const albumIds = [mbid, deezerAlbumId].filter(Boolean);
		try {
			const all = await listRequests({ take: 100 });
			ownRequests = all.filter((r) =>
				media === 'music'
					? r.mediaType === media &&
						(albumIds.includes(r.mbid ?? '') || albumIds.includes(r.deezerAlbumId ?? ''))
					: r.mediaType === media && String(r.tmdbId) === id
			);
		} catch {
			// Non-fatal: the request action still renders.
		} finally {
			loaded = true;
		}
	}

	// Track the identity props synchronously so intra-route navigation
	// between two detail pages reloads the request state (the reads must
	// happen inside the effect, not after an await).
	$effect(() => {
		const media = requestMediaType;
		const id = identity;
		void load(media, id);
	});

	async function cancelPending() {
		if (!activeRequest) return;
		cancelling = true;
		try {
			await cancelRequest(activeRequest.id);
			toasts.info(m.requests_cancelled({ title }));
			await load(requestMediaType, identity);
			onChange?.();
		} catch {
			toasts.error(m.requests_errorGeneric());
		} finally {
			cancelling = false;
		}
	}

	function handleSuccess() {
		void load(requestMediaType, identity);
		onChange?.();
	}
</script>

{#if loaded}
	{#if activeRequest}
		<div
			class="flex items-center gap-2 rounded-full bg-base-content/[0.04] py-1 pr-1 pl-2.5 {activeRequest.status ===
			'awaiting_target'
				? 'border border-warning/25'
				: ''}"
		>
			<RequestStatusBadge
				status={activeRequest.status}
				derivedStatus={activeRequest.derivedStatus}
				progress={activeRequest.downloadProgress}
				size="xs"
			/>
			{#if activeRequest.status === 'pending'}
				<button
					type="button"
					class="btn btn-circle btn-ghost btn-xs"
					disabled={cancelling}
					onclick={cancelPending}
					title={m.requests_cancelRequest()}
					aria-label={m.requests_cancelRequest()}
				>
					<X class="h-3.5 w-3.5" />
				</button>
			{/if}
		</div>
	{:else if fulfilledRequest && !outdated}
		<span
			class="inline-flex items-center gap-1.5 rounded-full bg-success/15 px-3 py-1 text-sm font-medium text-success"
		>
			<Check class="h-4 w-4" strokeWidth={2.5} />
			{m.requests_status_fulfilled()}
		</span>
	{/if}
	{#if requestable ?? (!activeRequest && !fulfilledRequest)}
		<button type="button" class="btn gap-1.5 btn-primary btn-sm" onclick={() => (showModal = true)}>
			{#if isMusic}
				<EighthNotes class="h-4 w-4" />
				{m.requests_requestAlbum()}
			{:else if mediaType === 'tv' && requestable}
				<Clapperboard class="h-4 w-4" />
				{m.requests_requestMore()}
			{:else if mediaType === 'tv'}
				<Clapperboard class="h-4 w-4" />
				{m.requests_requestSeries()}
			{:else}
				<Clapperboard class="h-4 w-4" />
				{m.requests_requestMovie()}
			{/if}
		</button>
	{/if}
{/if}

<RequestModal
	open={showModal}
	{mediaType}
	{tmdbId}
	{mbid}
	{deezerAlbumId}
	{title}
	{year}
	{posterPath}
	{coverUrl}
	onClose={() => (showModal = false)}
	onSuccess={handleSuccess}
/>

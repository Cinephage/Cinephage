<script lang="ts">
	import { translatedRefusal } from '#lib/components/requests/failure-reason.js';
	import { resolvePath } from '#lib/utils/routing.js';
	import { createSSE } from '#lib/sse/index.js';
	import { withBase } from '#lib/paths.js';
	import * as m from '#lib/paraglide/messages.js';
	import type { PageData } from './$types';
	import { onMount, untrack } from 'svelte';
	import {
		Loader2,
		Check,
		X,
		RotateCcw,
		BadgeCheck,
		EighthNotes,
		Inbox,
		Clock,
		Trash2
	} from '@lucide/svelte';
	import { toasts } from '#lib/stores/toast.svelte.js';
	import { NotificationBell } from '#lib/components/requests/index.js';
	import { SvelteSet } from 'svelte/reactivity';
	import { formatDisplayDateShort } from '#lib/utils/format.js';
	import {
		listRequestPage,
		listRequesters,
		getRequestCounts,
		cancelRequest,
		deleteRequest,
		approveRequest,
		declineRequest,
		retryRequest,
		fulfillRequest,
		bulkRequestAction,
		type MediaRequest,
		type RequestCountResponse
	} from '#lib/api/requests.js';
	import EditApproval from '#lib/components/requests/EditApproval.svelte';
	import RequestStatusBadge from '#lib/components/requests/RequestStatusBadge.svelte';
	import QuotaSummary from '#lib/components/requests/QuotaSummary.svelte';
	import ReportList from '#lib/components/problem-reports/ReportList.svelte';
	import { listReports } from '#lib/api/problem-reports.js';
	import { page } from '$app/state';
	import { goto } from '$app/navigation';
	import ModalWrapper from '#lib/components/ui/modal/ModalWrapper.svelte';
	import { ModalHeader, ModalFooter, ConfirmationModal } from '#lib/components/ui/modal/index.js';

	let { data }: { data: PageData } = $props();
	const isAdmin = $derived(data.role === 'admin');
	/** Non-admin choice, offered when the instance shares requests. */
	let scope = $state<'mine' | 'all'>('mine');
	const showAll = $derived(data.canSeeAll && scope === 'all');
	const showRequester = $derived(isAdmin || showAll);

	// In the URL, so a notification can point at the reports.
	const view = $derived(page.url.searchParams.get('view') === 'reports' ? 'reports' : 'requests');
	let openReports = $state(0);

	function showView(next: 'requests' | 'reports') {
		void goto(resolvePath(next === 'reports' ? '/requests?view=reports' : '/requests'), {
			replaceState: true
		});
	}

	let loading = $state(true);
	let rows = $state<Array<MediaRequest & { requestedByName?: string | null }>>([]);
	let counts = $state<RequestCountResponse | null>(null);
	// Admins land on the pending queue; viewers on everything they filed.
	// Initial value only - the filter is user-editable afterwards.
	// svelte-ignore state_referenced_locally
	let filter = $state<
		| 'all'
		| 'pending'
		| 'approved'
		| 'downloading'
		| 'partially_available'
		| 'fulfilled'
		| 'failed'
		| 'declined'
	>(data.role === 'admin' ? 'pending' : 'all');
	let mediaFilter = $state<'all' | 'movie' | 'series' | 'music'>('all');
	/** User id, or empty for everybody (admins only). */
	let requesterFilter = $state('');
	let requesters = $state<Array<{ id: string; name: string }>>([]);
	// Not above the bulk action's limit, so a fully selected page still works.
	const PAGE_SIZE = 50;
	let currentPage = $state(1);
	let total = $state(0);
	const totalPages = $derived(Math.max(1, Math.ceil(total / PAGE_SIZE)));
	/** Drops the answer of a load that a newer one has overtaken. */
	let loadSequence = 0;
	let selected = new SvelteSet<string>();
	let showDeclineModal = $state(false);
	let declineTarget = $state<string | 'bulk' | null>(null);
	let declineReason = $state('');
	let acting = $state(false);
	let removeTarget = $state<MediaRequest | null>(null);

	const filters = $derived([
		{ key: 'all', label: m.requests_filterAll() },
		{ key: 'pending', label: m.requests_status_pending() },
		{ key: 'approved', label: m.requests_status_approved() },
		{ key: 'downloading', label: m.requests_status_downloading() },
		{ key: 'partially_available', label: m.requests_status_partially_available() },
		{ key: 'fulfilled', label: m.requests_status_fulfilled() },
		{ key: 'failed', label: m.requests_status_failed() },
		{ key: 'declined', label: m.requests_filterDeclined() }
	] as const);

	/** `background` keeps the table on screen while its rows are fetched again. */
	async function load({ background = false } = {}) {
		const sequence = ++loadSequence;
		if (!background) loading = true;
		try {
			const [list, countData] = await Promise.all([
				listRequestPage({
					filter,
					mediaType: mediaFilter === 'all' ? undefined : mediaFilter,
					requestedBy: requesterFilter || undefined,
					scope: showAll ? 'all' : undefined,
					take: PAGE_SIZE,
					skip: (currentPage - 1) * PAGE_SIZE
				}),
				getRequestCounts()
			]);
			if (sequence !== loadSequence) return;
			rows = list.requests;
			total = list.total;
			counts = countData;
			selected.clear();
			// The last row of the last page can go away under the reader.
			if (rows.length === 0 && currentPage > totalPages) currentPage = totalPages;
		} catch {
			if (sequence === loadSequence) toasts.error(m.requests_errorLoad());
		} finally {
			if (sequence === loadSequence) loading = false;
		}
	}

	/**
	 * Names for the requester filter, loaded apart from the list: without
	 * them the filter is not offered and everything else works.
	 */
	async function loadRequesters() {
		try {
			requesters = await listRequesters();
		} catch {
			// Names are optional: without them the filter is simply not offered.
		}
	}

	/**
	 * Only a request that was filed since can bring a new name, so changes to
	 * the rows on screen do not fetch the names again.
	 */
	function onStreamEvent({ requestId }: { requestId?: string }) {
		if (isAdmin && requestId && !rows.some((row) => row.id === requestId)) {
			void loadRequesters();
		}
		void load({ background: true });
	}

	$effect(() => {
		void filter;
		void mediaFilter;
		void requesterFilter;
		void currentPage;
		void load();
	});

	onMount(() => {
		void listReports()
			.then((result) => (openReports = result.openCount))
			.catch(() => {});
		if (isAdmin) void loadRequesters();
	});

	// Live refresh: the stream carries a nudge only, so re-fetch on event. Other
	// people's changes are asked for only while their rows are on screen.
	let wasPaused = false;
	const sse = createSSE<{ 'requests:refresh': { requestId?: string } }>(
		() => withBase(showAll ? '/api/requests/stream?scope=all' : '/api/requests/stream'),
		{ 'requests:refresh': onStreamEvent }
	);
	// Nothing is heard while the tab is hidden: fetch once when it is shown again.
	$effect(() => {
		if (sse.isPaused) {
			wasPaused = true;
		} else if (wasPaused) {
			wasPaused = false;
			untrack(() => void load({ background: true }));
		}
	});

	function toggleSelected(id: string) {
		if (selected.has(id)) {
			selected.delete(id);
		} else {
			selected.add(id);
		}
	}

	function openDecline(id: string | 'bulk') {
		declineTarget = id;
		declineReason = '';
		showDeclineModal = true;
	}

	async function submitDecline() {
		if (!declineReason.trim()) return;
		acting = true;
		try {
			if (declineTarget === 'bulk') {
				const outcomes = await bulkRequestAction([...selected], 'decline', declineReason.trim());
				const ok = outcomes.filter((o) => o.ok).length;
				if (ok > 0) {
					toasts.success(m.requests_bulkDeclined({ count: ok }));
				} else {
					toasts.error(m.requests_errorGeneric());
				}
			} else if (declineTarget) {
				await declineRequest(declineTarget, declineReason.trim());
				toasts.success(m.requests_declined());
			}
			showDeclineModal = false;
			await load();
		} catch {
			toasts.error(m.requests_errorGeneric());
		} finally {
			acting = false;
		}
	}

	async function act(fn: () => Promise<unknown>, successMessage: string) {
		acting = true;
		try {
			await fn();
			toasts.success(successMessage);
			await load();
		} catch (error) {
			const apiError = error as { message?: string };
			toasts.error(apiError.message ?? m.requests_errorGeneric());
		} finally {
			acting = false;
		}
	}

	async function bulkApprove() {
		if (selected.size === 0) return;
		acting = true;
		try {
			const outcomes = await bulkRequestAction([...selected], 'approve');
			const ok = outcomes.filter((o) => o.ok).length;
			if (ok > 0) {
				toasts.success(m.requests_bulkApproved({ count: ok }));
			} else {
				toasts.error(m.requests_errorGeneric());
			}
			await load();
		} catch {
			toasts.error(m.requests_errorGeneric());
		} finally {
			acting = false;
		}
	}

	function scopeSummary(row: MediaRequest): string {
		if (row.mediaType === 'movie') return '';
		const parts: string[] = [];
		if (row.seasons?.length) {
			parts.push(
				m.requests_scopeSeasons({
					seasons: [...(row.seasons ?? [])].sort((a, b) => a - b).join(', ')
				})
			);
		}
		if (row.episodes?.length) {
			parts.push(
				m.requests_scopeEpisodes({
					episodes: (row.episodes ?? [])
						.map((e) => `S${e.seasonNumber}E${e.episodeNumber}`)
						.join(', ')
				})
			);
		}
		return parts.join(' · ');
	}

	function detailHref(row: MediaRequest): string {
		if (row.mediaType === 'music') {
			if (row.albumId) return resolvePath(`/library/music/${row.albumId}`);
			const albumRef = row.mbid ?? (row.deezerAlbumId && `deezer-album-${row.deezerAlbumId}`);
			return resolvePath(albumRef ? `/discover/music/${albumRef}` : '/requests');
		}
		return resolvePath(
			row.mediaType === 'movie' ? `/discover/movie/${row.tmdbId}` : `/discover/tv/${row.tmdbId}`
		);
	}

	/** Decided requests can be cleared from the list outright. */
	const isRemovable = (status: MediaRequest['status']): boolean =>
		status === 'declined' ||
		status === 'expired' ||
		status === 'cancelled' ||
		status === 'fulfilled';

	async function confirmRemove() {
		if (!removeTarget) return;
		const target = removeTarget;
		await act(async () => {
			await deleteRequest(target.id);
			removeTarget = null;
		}, m.requests_removed());
	}
</script>

<svelte:head>
	<title
		>{showRequester ? m.requests_allRequests() : m.requests_myRequests()} - {m.common_appName()}</title
	>
</svelte:head>

<div class="space-y-6">
	<!-- Header -->
	<div class="flex items-center justify-between">
		<div>
			<h1 class="text-2xl font-bold">
				{showRequester ? m.requests_allRequests() : m.requests_myRequests()}
			</h1>
			<p class="mt-1 text-sm text-base-content/70">{m.requests_pageSubtitle()}</p>
		</div>
		<div class="flex items-center gap-2">
			{#if isAdmin && counts && counts.counts.pending > 0}
				<span class="badge gap-1.5 font-medium badge-warning">
					<Clock class="h-4 w-4" />
					{m.requests_pendingCount({ count: counts.counts.pending })}
				</span>
			{/if}
			<!-- Desktop only: mobile already has a bell inline in its own
			     app-bar header (see root +layout.svelte). -->
			<div class="hidden items-center lg:flex">
				<div class="mx-1 h-7 w-px bg-base-content/15"></div>
				<NotificationBell />
			</div>
		</div>
	</div>

	<div class="tabs-border tabs">
		<button
			type="button"
			class="tab {view === 'requests' ? 'tab-active' : ''}"
			onclick={() => showView('requests')}
		>
			{m.problems_tabRequests()}
		</button>
		<button
			type="button"
			class="tab gap-1.5 {view === 'reports' ? 'tab-active' : ''}"
			onclick={() => showView('reports')}
		>
			{m.problems_tabReports()}
			{#if openReports > 0}
				<span class="badge badge-sm badge-warning">{openReports}</span>
			{/if}
		</button>
	</div>

	{#if view === 'reports'}
		<ReportList {isAdmin} bind:openCount={openReports} />
	{:else}
		{#if !isAdmin && counts}
			<div class="grid gap-2 sm:grid-cols-3">
				<QuotaSummary quota={counts.quota.movie} type="movie" />
				<QuotaSummary quota={counts.quota.tv} type="tv" />
				<QuotaSummary quota={counts.quota.music} type="music" />
			</div>
		{/if}

		<!-- Awaiting-target hint: these requests park until a writable
	     destination exists; the sweep retries them automatically. -->
		{#if counts && counts.counts.awaiting_target > 0}
			<div
				class="flex items-start gap-2 rounded-xl border border-warning/25 bg-warning/10 px-3.5 py-2.5 text-sm text-warning"
			>
				<Clock class="mt-0.5 h-4 w-4 shrink-0" />
				<span>
					{m.requests_awaitingHint()}
					{m.requests_awaitingTargetHint()}
				</span>
			</div>
		{/if}

		<!-- Toolbar -->
		<div class="flex flex-wrap items-center gap-3">
			{#if data.canSeeAll}
				<div class="join" role="group">
					{#each [{ key: 'mine', label: m.requests_scopeMine() }, { key: 'all', label: m.requests_filterAll() }] as const as choice (choice.key)}
						<button
							type="button"
							class="btn join-item btn-sm {scope === choice.key ? 'btn-selected' : 'btn-ghost'}"
							aria-pressed={scope === choice.key}
							onclick={() => {
								scope = choice.key;
								currentPage = 1;
							}}
						>
							{choice.label}
						</button>
					{/each}
				</div>
			{/if}
			<div class="tabs-boxed tabs w-fit">
				{#each filters as f (f.key)}
					<button
						type="button"
						class="tab {filter === f.key ? 'tab-active' : ''}"
						onclick={() => {
							filter = f.key;
							currentPage = 1;
						}}
					>
						{f.label}
					</button>
				{/each}
			</div>
			<select
				class="select w-34 select-sm"
				bind:value={mediaFilter}
				onchange={() => (currentPage = 1)}
			>
				<option value="all">{m.requests_mediaAll()}</option>
				<option value="movie">{m.requests_movies()}</option>
				<option value="series">{m.requests_series()}</option>
				<option value="music">{m.nav_music()}</option>
			</select>
			{#if isAdmin && requesters.length > 0}
				<select
					class="select w-44 select-sm"
					aria-label={m.requests_colRequestedBy()}
					bind:value={requesterFilter}
					onchange={() => (currentPage = 1)}
				>
					<option value="">{m.requests_requesterAll()}</option>
					{#each requesters as person (person.id)}
						<option value={person.id}>{person.name}</option>
					{/each}
				</select>
			{/if}
		</div>

		<!-- Selection toolbar (admin, replaces the floating bulk bar) -->
		{#if isAdmin && selected.size > 0}
			<div class="flex flex-wrap items-center gap-2">
				<span class="text-xs text-base-content/60">
					{m.requests_selectedCount({ count: selected.size })}
				</span>
				<div class="divider mx-1 divider-horizontal h-6"></div>
				<button
					type="button"
					class="btn btn-ghost text-success btn-xs"
					disabled={acting}
					onclick={bulkApprove}
				>
					<Check class="h-3.5 w-3.5" />
					{m.requests_approve()}
				</button>
				<button
					type="button"
					class="btn btn-ghost text-error btn-xs"
					disabled={acting}
					onclick={() => openDecline('bulk')}
				>
					<X class="h-3.5 w-3.5" />
					{m.requests_decline()}
				</button>
				<div class="ml-auto"></div>
				<button type="button" class="btn btn-ghost btn-xs" onclick={() => selected.clear()}>
					{m.action_cancel()}
				</button>
			</div>
		{/if}

		<!-- List -->
		{#if loading}
			<div class="flex items-center justify-center py-12">
				<Loader2 class="h-5 w-5 animate-spin text-base-content/60" />
			</div>
		{:else if rows.length === 0}
			<div class="py-12 text-center text-base-content/60">
				<Inbox class="mx-auto mb-4 h-12 w-12 opacity-40" />
				<p class="text-lg font-medium">{m.requests_empty()}</p>
				<p class="mt-1 text-sm">{m.requests_emptyHint()}</p>
			</div>
		{:else}
			<div class="overflow-x-auto">
				<table class="table table-sm">
					<thead>
						<tr>
							{#if isAdmin}
								<th class="w-10"></th>
							{/if}
							<th>{m.requests_colTitle()}</th>
							<th class="hidden md:table-cell">{m.requests_colStatus()}</th>
							{#if showRequester}
								<th class="hidden md:table-cell">{m.requests_colRequestedBy()}</th>
							{/if}
							<th class="hidden md:table-cell">{m.requests_colRequested()}</th>
							<th class="w-10"></th>
						</tr>
					</thead>
					<tbody>
						{#each rows as row (row.id)}
							<tr class="hover {selected.has(row.id) ? 'bg-primary/4' : ''}">
								{#if isAdmin}
									<td class="w-10">
										<input
											type="checkbox"
											class="checkbox checkbox-xs checkbox-primary"
											checked={selected.has(row.id)}
											onchange={() => toggleSelected(row.id)}
											aria-label={row.title}
										/>
									</td>
								{/if}
								<td>
									<div class="flex items-center gap-3">
										<div class="w-11 shrink-0 overflow-hidden rounded">
											{#if row.mediaType === 'music'}
												{#if row.coverUrl}
													<img
														src={withBase(row.coverUrl)}
														alt=""
														loading="lazy"
														class="aspect-square w-full object-cover"
													/>
												{:else}
													<div
														class="flex aspect-square w-full items-center justify-center bg-base-300 text-base-content/30"
													>
														<EighthNotes class="h-3.5 w-3.5" />
													</div>
												{/if}
											{:else if row.posterPath}
												<img
													src={withBase(`/api/images/tmdb/w92${row.posterPath}`)}
													alt=""
													loading="lazy"
													class="aspect-2/3 w-full object-cover"
												/>
											{:else}
												<div
													class="flex aspect-2/3 w-full items-center justify-center bg-base-300 text-base-content/30"
												>
													<Inbox class="h-3.5 w-3.5" />
												</div>
											{/if}
										</div>
										<div class="min-w-0">
											<div class="flex items-center gap-2">
												<a
													href={detailHref(row)}
													class="flex items-center gap-2 hover:text-primary"
												>
													<span class="max-w-48 truncate font-medium" title={row.title}>
														{row.title}
													</span>
													{#if row.year}
														<span class="text-base-content/60">({row.year})</span>
													{/if}
												</a>
												{#if row.autoApproved}
													<span class="badge badge-outline badge-xs">
														{m.requests_autoApproved()}
													</span>
												{/if}
											</div>
											<div class="mt-0.5 text-xs text-base-content/60 md:hidden">
												{#if showRequester && row.requestedByName}{row.requestedByName} ·{/if}
												{formatDisplayDateShort(row.createdAt)}
											</div>
											<div class="mt-1 md:hidden">
												<RequestStatusBadge
													status={row.status}
													derivedStatus={row.derivedStatus}
													progress={row.downloadProgress}
													size="xs"
												/>
											</div>
											{#if scopeSummary(row)}
												<div class="mt-0.5 text-xs text-base-content/60">{scopeSummary(row)}</div>
											{/if}
											{#if row.scoringProfileName}
												<div class="mt-0.5 text-xs text-base-content/60">
													{m.requests_profileLabel({ name: row.scoringProfileName })}
												</div>
											{/if}
											{#if row.desiredResolution}
												<div class="mt-0.5 text-xs text-base-content/60">
													{m.requests_profileResolution({ range: row.desiredResolution })}
												</div>
											{/if}
											{#if row.maxResolution}
												<div class="mt-0.5 text-xs text-base-content/60">
													{m.requests_maxResolution({ resolution: row.maxResolution })}
												</div>
											{/if}
											{#if (row.status === 'declined' || row.status === 'expired') && row.declineReason}
												<div class="mt-0.5 text-xs text-base-content/60">
													{m.requests_reason({ reason: row.declineReason })}
												</div>
											{/if}
											{#if row.status === 'failed' && row.failureReason}
												<div class="mt-0.5 text-xs text-error">
													{m.requests_reason({
														reason: translatedRefusal(row.failureReason) ?? row.failureReason
													})}
												</div>
											{/if}
										</div>
									</div>
								</td>
								<td class="hidden md:table-cell">
									<RequestStatusBadge
										status={row.status}
										derivedStatus={row.derivedStatus}
										progress={row.downloadProgress}
										size="xs"
									/>
								</td>
								{#if showRequester}
									<td class="hidden text-sm md:table-cell">{row.requestedByName ?? '-'}</td>
								{/if}
								<td class="hidden text-sm whitespace-nowrap text-base-content/60 md:table-cell">
									{formatDisplayDateShort(row.createdAt)}
								</td>
								<td class="w-10">
									<div class="flex items-center justify-end gap-1">
										{#if isAdmin}
											{#if row.status === 'pending' || row.status === 'awaiting_target' || row.status === 'failed'}
												<button
													type="button"
													class="btn gap-1.5 btn-primary btn-sm"
													disabled={acting}
													title={m.requests_approve()}
													aria-label={m.requests_approve()}
													onclick={() => act(() => approveRequest(row.id), m.requests_approved())}
												>
													<Check class="h-4 w-4" />
													<span class="hidden lg:inline">{m.requests_approve()}</span>
												</button>
												{#if row.status === 'pending' && row.mediaType !== 'music'}
													<EditApproval
														requestId={row.id}
														disabled={acting}
														onDone={() => load()}
													/>
												{/if}
												<button
													type="button"
													class="btn gap-1.5 btn-ghost btn-sm"
													disabled={acting}
													title={m.requests_decline()}
													aria-label={m.requests_decline()}
													onclick={() => openDecline(row.id)}
												>
													<X class="h-4 w-4" />
													<span class="hidden lg:inline">{m.requests_decline()}</span>
												</button>
											{/if}
											{#if row.status === 'failed'}
												<button
													type="button"
													class="btn btn-square btn-ghost btn-sm"
													disabled={acting}
													title={m.requests_retry()}
													aria-label={m.requests_retry()}
													onclick={() => act(() => retryRequest(row.id), m.requests_retried())}
												>
													<RotateCcw class="h-3.5 w-3.5" />
												</button>
											{/if}
											{#if row.status !== 'fulfilled' && row.status !== 'declined' && row.status !== 'expired' && row.status !== 'cancelled'}
												<button
													type="button"
													class="btn btn-square btn-ghost btn-sm"
													disabled={acting}
													title={m.requests_markFulfilledHint()}
													aria-label={m.requests_markFulfilled()}
													onclick={() =>
														act(() => fulfillRequest(row.id), m.requests_fulfilledMsg())}
												>
													<BadgeCheck class="h-4 w-4" />
												</button>
											{/if}
											{#if isRemovable(row.status)}
												<button
													type="button"
													class="btn btn-ghost text-error btn-xs"
													disabled={acting}
													title={m.requests_remove()}
													aria-label={m.requests_remove()}
													onclick={() => (removeTarget = row)}
												>
													<Trash2 class="h-3.5 w-3.5" />
												</button>
											{/if}
										{:else if row.own === false}
											<!-- Somebody else's request is read-only. -->
										{:else if row.status === 'pending'}
											<button
												type="button"
												class="btn btn-ghost text-error btn-xs"
												disabled={acting}
												title={m.requests_cancelRequest()}
												aria-label={m.requests_cancelRequest()}
												onclick={() =>
													act(
														() => cancelRequest(row.id),
														m.requests_cancelled({ title: row.title })
													)}
											>
												<X class="h-4 w-4" />
											</button>
										{:else if isRemovable(row.status)}
											<button
												type="button"
												class="btn btn-ghost text-error btn-xs"
												disabled={acting}
												title={m.requests_remove()}
												aria-label={m.requests_remove()}
												onclick={() => (removeTarget = row)}
											>
												<Trash2 class="h-3.5 w-3.5" />
											</button>
										{/if}
									</div>
								</td>
							</tr>
						{/each}
					</tbody>
				</table>
			</div>
		{/if}

		{#if totalPages > 1}
			<div class="flex items-center justify-center gap-3">
				<button
					type="button"
					class="btn btn-ghost btn-sm"
					disabled={loading || currentPage <= 1}
					onclick={() => (currentPage -= 1)}
				>
					{m.reports_pagination_prev()}
				</button>
				<span class="text-xs text-base-content/60">{currentPage} / {totalPages}</span>
				<button
					type="button"
					class="btn btn-ghost btn-sm"
					disabled={loading || currentPage >= totalPages}
					onclick={() => (currentPage += 1)}
				>
					{m.reports_pagination_next()}
				</button>
			</div>
		{/if}
	{/if}
</div>

<!-- Decline modal -->
<ModalWrapper open={showDeclineModal} onClose={() => (showDeclineModal = false)} maxWidth="md">
	<ModalHeader title={m.requests_declineTitle()} onClose={() => (showDeclineModal = false)} />
	<div class="space-y-3">
		<p class="text-sm text-base-content/60">{m.requests_declineReasonHint()}</p>
		<textarea
			class="textarea-bordered textarea w-full"
			rows="3"
			bind:value={declineReason}
			placeholder={m.requests_declineReasonPlaceholder()}></textarea>
	</div>
	<ModalFooter
		saving={acting}
		saveDisabled={!declineReason.trim()}
		saveLabel={m.requests_decline()}
		onSave={submitDecline}
		onCancel={() => (showDeclineModal = false)}
	/>
</ModalWrapper>

<!-- Remove confirmation -->
<ConfirmationModal
	open={removeTarget !== null}
	title={m.requests_removeTitle()}
	message={removeTarget ? m.requests_removeBody({ title: removeTarget.title }) : ''}
	confirmLabel={m.requests_remove()}
	confirmVariant="error"
	loading={acting}
	onConfirm={confirmRemove}
	onCancel={() => (removeTarget = null)}
/>

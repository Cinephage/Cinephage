<script lang="ts">
	import { Download, Hourglass, X } from '@lucide/svelte';
	import { getHeldReleases, grabHeldRelease, removeHeldRelease } from '#lib/api/monitoring.js';
	import { ConfirmationModal } from '#lib/components/ui/modal/index.js';
	import * as m from '#lib/paraglide/messages.js';
	import { toasts } from '#lib/stores/toast.svelte.js';
	import type { HeldRelease } from '#lib/types/held-release.js';
	import { formatBytes, formatDuration } from '#lib/utils/format.js';
	import { getMediaLink } from '#lib/utils/media-link.js';

	/**
	 * The releases that a delay profile holds back, of one title or of all of them.
	 * Takes no room when there are none.
	 */
	interface Props {
		movieId?: string;
		seriesId?: string;
	}

	let { movieId, seriesId }: Props = $props();

	const REFRESH_MS = 60_000;
	const COLLAPSED_COUNT = 5;

	let releases = $state<HeldRelease[]>([]);
	let now = $state(Date.now());
	let expanded = $state(false);
	let busyId = $state<string | null>(null);
	let toRemove = $state<HeldRelease | null>(null);
	let blocklist = $state(false);

	const isForOneTitle = $derived(Boolean(movieId || seriesId));
	const shown = $derived(expanded ? releases : releases.slice(0, COLLAPSED_COUNT));

	// An answer for a title that was left, or older than a later one, is dropped.
	let latestRequest = 0;

	async function refresh(filter: Props): Promise<void> {
		const request = ++latestRequest;
		try {
			const response = await getHeldReleases(filter);
			if (request !== latestRequest) return;
			releases = response.releases;
			now = Date.now();
		} catch {
			// The list is an extra on every page it is on: the next try may work.
		}
	}

	$effect(() => {
		const filter = { movieId, seriesId };
		releases = [];
		expanded = false;
		void refresh(filter);
		const timer = setInterval(() => {
			if (document.visibilityState === 'visible') void refresh(filter);
		}, REFRESH_MS);
		return () => {
			clearInterval(timer);
			latestRequest++;
		};
	});

	function waitLabel(release: HeldRelease): string {
		const left = Date.parse(release.processAt) - now;
		return left > 0
			? m.heldReleases_remaining({ duration: formatDuration(Math.max(left, 60_000)) })
			: m.heldReleases_due();
	}

	function details(release: HeldRelease): string {
		return [
			release.resolution,
			release.size ? formatBytes(release.size) : null,
			release.protocol === 'torrent'
				? m.activity_filters_torrent()
				: release.protocol === 'usenet'
					? m.activity_filters_usenet()
					: release.protocol,
			release.indexerName,
			m.heldReleases_score({ score: release.score })
		]
			.filter(Boolean)
			.join(' · ');
	}

	function mediaHref(release: HeldRelease): string {
		return release.movieId
			? getMediaLink({ mediaType: 'movie', mediaId: release.movieId })
			: getMediaLink({ mediaType: 'tv', mediaId: release.seriesId ?? '' });
	}

	const reasonOf = (error: unknown) => (error instanceof Error ? error.message : undefined);

	async function grab(release: HeldRelease): Promise<void> {
		busyId = release.id;
		try {
			await grabHeldRelease(release.id);
			toasts.success(m.heldReleases_grabbed(), { description: release.title });
		} catch (error) {
			toasts.error(m.heldReleases_grabFailed(), { description: reasonOf(error) });
		} finally {
			busyId = null;
			await refresh({ movieId, seriesId });
		}
	}

	function askToRemove(release: HeldRelease): void {
		blocklist = false;
		toRemove = release;
	}

	async function remove(): Promise<void> {
		if (!toRemove) return;
		const { id } = toRemove;
		busyId = id;
		try {
			await removeHeldRelease(id, { blocklist });
			toasts.success(m.heldReleases_removed());
		} catch (error) {
			toasts.error(m.heldReleases_removeFailed(), { description: reasonOf(error) });
		} finally {
			busyId = null;
			toRemove = null;
			await refresh({ movieId, seriesId });
		}
	}
</script>

{#if releases.length > 0}
	<section class="rounded-xl border border-base-300 bg-base-100 p-4 sm:p-5">
		<h2 class="flex items-center gap-2 font-semibold">
			<Hourglass class="h-4 w-4 shrink-0 text-warning" />
			{m.heldReleases_title()}
			<span class="badge badge-ghost badge-sm">{releases.length}</span>
		</h2>
		<p class="mt-1 text-sm text-base-content/70">{m.heldReleases_hint()}</p>

		<ul class="mt-3 divide-y divide-base-300">
			{#each shown as release (release.id)}
				<li class="flex flex-col gap-2 py-3 last:pb-0 sm:flex-row sm:items-center sm:gap-4">
					<div class="min-w-0 flex-1">
						{#if !isForOneTitle && release.mediaTitle}
							<a href={mediaHref(release)} class="link font-medium link-hover">
								{release.mediaTitle}
							</a>
						{/if}
						<p class="text-sm break-all">{release.title}</p>
						<p class="text-xs text-base-content/60">{details(release)}</p>
					</div>
					<div class="flex shrink-0 flex-wrap items-center gap-2">
						<span
							class="badge badge-outline badge-sm badge-warning"
							title={new Date(release.processAt).toLocaleString()}
						>
							{waitLabel(release)}
						</span>
						<button
							type="button"
							class="btn gap-1.5 btn-primary btn-sm"
							disabled={busyId !== null}
							onclick={() => grab(release)}
						>
							{#if busyId === release.id}
								<span class="loading loading-xs loading-spinner"></span>
							{:else}
								<Download class="h-3.5 w-3.5" />
							{/if}
							{m.heldReleases_grab()}
						</button>
						<button
							type="button"
							class="btn gap-1.5 btn-ghost btn-sm"
							disabled={busyId !== null}
							onclick={() => askToRemove(release)}
						>
							<X class="h-3.5 w-3.5" />
							{m.action_remove()}
						</button>
					</div>
				</li>
			{/each}
		</ul>

		{#if releases.length > COLLAPSED_COUNT}
			<button
				type="button"
				class="btn mt-3 btn-ghost btn-sm"
				aria-expanded={expanded}
				onclick={() => (expanded = !expanded)}
			>
				{expanded ? m.heldReleases_showLess() : m.heldReleases_showAll({ count: releases.length })}
			</button>
		{/if}
	</section>
{/if}

<ConfirmationModal
	open={toRemove !== null}
	title={m.heldReleases_removeTitle()}
	message={m.heldReleases_removeMessage()}
	confirmLabel={m.action_remove()}
	confirmVariant="error"
	loading={busyId !== null}
	onConfirm={remove}
	onCancel={() => (toRemove = null)}
>
	<p class="text-sm break-all text-base-content/70">{toRemove?.title}</p>
	<label class="label cursor-pointer justify-start gap-2 py-1">
		<input type="checkbox" class="checkbox checkbox-sm" bind:checked={blocklist} />
		<span class="label-text text-sm whitespace-normal">{m.activity_detail_alsoBlocklist()}</span>
	</label>
</ConfirmationModal>

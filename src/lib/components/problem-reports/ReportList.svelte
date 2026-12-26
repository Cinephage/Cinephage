<script lang="ts">
	import { Check, Flag, Loader2, Trash2, X } from '@lucide/svelte';
	import { withBase } from '#lib/paths.js';
	import { resolvePath } from '#lib/utils/routing.js';
	import { formatDisplayDateShort } from '#lib/utils/format.js';
	import { ModalFooter, ModalHeader, ModalWrapper } from '#lib/components/ui/modal/index.js';
	import { toasts } from '#lib/stores/toast.svelte.js';
	import { notifications } from '#lib/stores/notifications.svelte.js';
	import * as m from '#lib/paraglide/messages.js';
	import { closeReport, deleteReport, listReports } from '#lib/api/problem-reports.js';
	import type { MediaReport, MediaReportKind } from '#lib/shared/media-reports.js';

	interface Props {
		isAdmin: boolean;
		/** How many are open, for the tab that shows this list. */
		openCount?: number;
	}

	let { isAdmin, openCount = $bindable(0) }: Props = $props();

	const KIND_LABELS: Record<MediaReportKind, () => string> = {
		audio: m.problems_kindShort_audio,
		subtitles: m.problems_kindShort_subtitles,
		video: m.problems_kindShort_video,
		wrong_content: m.problems_kindShort_wrong_content,
		playback: m.problems_kindShort_playback,
		other: m.problems_kindShort_other
	};
	const PAGES = { movie: 'movie', series: 'tv', album: 'music' };

	let reports = $state<MediaReport[]>([]);
	let closed = $state(false);
	let loading = $state(true);
	let busyId = $state<string | null>(null);
	let answering = $state<{ report: MediaReport; status: 'resolved' | 'dismissed' } | null>(null);
	let answer = $state('');

	// A report filed or answered elsewhere arrives as a notification.
	$effect(() => {
		void notifications.feed;
		void load(closed);
	});

	async function load(showClosed: boolean) {
		try {
			const result = await listReports(showClosed);
			if (showClosed !== closed) return;
			reports = result.reports;
			openCount = result.openCount;
		} catch {
			toasts.error(m.problems_errorLoad());
		} finally {
			loading = false;
		}
	}

	async function run(report: MediaReport, action: () => Promise<unknown>) {
		busyId = report.id;
		try {
			await action();
			answering = null;
			await load(closed);
		} catch (error) {
			toasts.error(error instanceof Error ? error.message : String(error));
		} finally {
			busyId = null;
		}
	}

	function openAnswer(report: MediaReport, status: 'resolved' | 'dismissed') {
		answer = '';
		answering = { report, status };
	}

	function episodeOf({ seasonNumber, episodeNumber }: MediaReport): string {
		if (seasonNumber === null) return '';
		const season = `S${String(seasonNumber).padStart(2, '0')}`;
		return episodeNumber === null ? season : `${season}E${String(episodeNumber).padStart(2, '0')}`;
	}
</script>

<div class="space-y-4">
	<div class="tabs-boxed tabs w-fit">
		<button type="button" class="tab {closed ? '' : 'tab-active'}" onclick={() => (closed = false)}>
			{m.problems_open()}
		</button>
		<button type="button" class="tab {closed ? 'tab-active' : ''}" onclick={() => (closed = true)}>
			{m.problems_closed()}
		</button>
	</div>

	{#if loading}
		<div class="flex items-center justify-center py-12">
			<Loader2 class="h-5 w-5 animate-spin text-base-content/40" />
		</div>
	{:else if reports.length === 0}
		<div class="py-12 text-center text-base-content/60">
			<Flag class="mx-auto mb-4 h-12 w-12 opacity-40" />
			<p class="text-lg font-medium">{m.problems_empty()}</p>
			<p class="mt-1 text-sm">{m.problems_emptyHint()}</p>
		</div>
	{:else}
		<ul class="divide-y divide-base-content/10">
			{#each reports as report (report.id)}
				<li class="flex flex-wrap items-start gap-3 py-3">
					<div class="w-10 shrink-0 overflow-hidden rounded">
						{#if report.posterPath}
							<img
								src={withBase(`/api/images/tmdb/w92${report.posterPath}`)}
								alt=""
								loading="lazy"
								class="aspect-2/3 w-full object-cover"
							/>
						{:else}
							<div
								class="flex aspect-2/3 w-full items-center justify-center bg-base-300 text-base-content/30"
							>
								<Flag class="h-3.5 w-3.5" />
							</div>
						{/if}
					</div>
					<div class="min-w-0 flex-1">
						<div class="flex flex-wrap items-center gap-2">
							<a
								href={resolvePath(`/library/${PAGES[report.mediaType]}/${report.mediaId}`)}
								class="font-medium hover:text-primary"
							>
								{report.title}
								{#if report.year}
									<span class="font-normal text-base-content/60">({report.year})</span>
								{/if}
							</a>
							{#if episodeOf(report)}
								<span class="font-mono text-xs text-base-content/60">{episodeOf(report)}</span>
							{/if}
							<span class="badge badge-sm badge-warning">{KIND_LABELS[report.kind]()}</span>
							{#if report.status !== 'open'}
								<span
									class="badge badge-sm {report.status === 'resolved'
										? 'badge-success'
										: 'badge-ghost'}"
								>
									{report.status === 'resolved'
										? m.problems_status_resolved()
										: m.problems_status_dismissed()}
								</span>
							{/if}
						</div>
						{#if report.message}
							<p class="mt-1 text-sm wrap-break-word whitespace-pre-line">{report.message}</p>
						{/if}
						{#if report.answer}
							<p class="mt-1 text-sm wrap-break-word whitespace-pre-line text-base-content/70">
								{m.problems_answer({ text: report.answer })}
							</p>
						{/if}
						<p class="mt-1 text-xs text-base-content/50">
							{#if isAdmin && report.reportedByName}
								{m.problems_by({ name: report.reportedByName })} ·
							{/if}
							{formatDisplayDateShort(report.createdAt)}
						</p>
					</div>
					<div class="flex items-center gap-1">
						{#if isAdmin && report.status === 'open'}
							<button
								type="button"
								class="btn gap-1 btn-ghost text-success btn-xs"
								disabled={busyId === report.id}
								onclick={() => openAnswer(report, 'resolved')}
							>
								<Check class="h-4 w-4" />
								{m.problems_resolve()}
							</button>
							<button
								type="button"
								class="btn btn-ghost btn-xs"
								disabled={busyId === report.id}
								title={m.problems_dismiss()}
								aria-label={m.problems_dismiss()}
								onclick={() => openAnswer(report, 'dismissed')}
							>
								<X class="h-4 w-4" />
							</button>
						{:else}
							{const label = $derived(
								report.status === 'open' ? m.problems_withdraw() : m.action_delete()
							)}
							<button
								type="button"
								class="btn btn-ghost btn-xs"
								disabled={busyId === report.id}
								title={label}
								aria-label={label}
								onclick={() => run(report, () => deleteReport(report.id))}
							>
								<Trash2 class="h-4 w-4" />
							</button>
						{/if}
					</div>
				</li>
			{/each}
		</ul>
	{/if}
</div>

<ModalWrapper open={answering !== null} onClose={() => (answering = null)} maxWidth="lg">
	{#if answering}
		{const { report, status } = $derived(answering)}
		<ModalHeader
			title={status === 'resolved' ? m.problems_resolve() : m.problems_dismiss()}
			onClose={() => (answering = null)}
		/>
		<div class="form-control">
			<label class="label py-1" for="report-answer">
				<span class="label-text">
					{m.problems_answerLabel({ name: report.reportedByName ?? '' })}
				</span>
			</label>
			<textarea
				id="report-answer"
				class="textarea-bordered textarea w-full"
				rows="3"
				maxlength="1000"
				bind:value={answer}></textarea>
		</div>
		<ModalFooter
			onCancel={() => (answering = null)}
			onSave={() => run(report, () => closeReport(report.id, { status, answer }))}
			saving={busyId === report.id}
		/>
	{/if}
</ModalWrapper>

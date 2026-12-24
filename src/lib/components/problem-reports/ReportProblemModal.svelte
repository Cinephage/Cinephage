<script lang="ts">
	import { untrack } from 'svelte';
	import { Loader2 } from '@lucide/svelte';
	import { ModalHeader, ModalWrapper } from '#lib/components/ui/modal/index.js';
	import { FormInput, FormSelect } from '#lib/components/ui/form/index.js';
	import { toasts } from '#lib/stores/toast.svelte.js';
	import * as m from '#lib/paraglide/messages.js';
	import { createReport } from '#lib/api/problem-reports.js';
	import {
		MEDIA_REPORT_KINDS,
		type MediaReport,
		type MediaReportKind
	} from '#lib/shared/media-reports.js';

	interface Props {
		open: boolean;
		mediaType: MediaReport['mediaType'];
		mediaId: string;
		title: string;
		onClose: () => void;
	}

	let { open, mediaType, mediaId, title, onClose }: Props = $props();

	const KIND_LABELS: Record<MediaReportKind, () => string> = {
		audio: m.problems_kind_audio,
		subtitles: m.problems_kind_subtitles,
		video: m.problems_kind_video,
		wrong_content: m.problems_kind_wrong_content,
		playback: m.problems_kind_playback,
		other: m.problems_kind_other
	};

	let kind = $state<MediaReportKind>('audio');
	let season = $state('');
	let episode = $state('');
	let message = $state('');
	let sending = $state(false);
	let error = $state<string | null>(null);

	$effect(() => {
		if (!open) return;
		untrack(() => {
			kind = 'audio';
			season = episode = message = '';
			error = null;
		});
	});

	const toNumber = (value: string) => (value.trim() === '' ? null : Number(value));

	async function send() {
		sending = true;
		error = null;
		try {
			await createReport({
				mediaType,
				mediaId,
				kind,
				seasonNumber: toNumber(season),
				episodeNumber: toNumber(episode),
				message
			});
			toasts.success(m.problems_sent());
			onClose();
		} catch (cause) {
			error = cause instanceof Error ? cause.message : String(cause);
		} finally {
			sending = false;
		}
	}
</script>

<ModalWrapper {open} {onClose} maxWidth="lg">
	<ModalHeader title={m.problems_modalTitle({ title })} {onClose} />

	<form
		class="space-y-4"
		onsubmit={(event) => {
			event.preventDefault();
			void send();
		}}
	>
		<FormSelect
			label={m.problems_kindLabel()}
			id="report-kind"
			value={kind}
			options={MEDIA_REPORT_KINDS.map((value) => ({ value, label: KIND_LABELS[value]() }))}
			onchange={(value) => (kind = value as MediaReportKind)}
		/>

		{#if mediaType === 'series'}
			<div>
				<div class="grid grid-cols-2 gap-3">
					<FormInput
						label={m.problems_season()}
						id="report-season"
						type="number"
						min={0}
						value={season}
						onchange={(value) => (season = String(value))}
					/>
					<FormInput
						label={m.problems_episode()}
						id="report-episode"
						type="number"
						min={0}
						value={episode}
						disabled={season.trim() === ''}
						onchange={(value) => (episode = String(value))}
					/>
				</div>
				<p class="mt-1 text-xs text-base-content/60">{m.problems_episodeHint()}</p>
			</div>
		{/if}

		<div class="form-control">
			<label class="label py-1" for="report-message">
				<span class="label-text">{m.problems_message()}</span>
			</label>
			<textarea
				id="report-message"
				class="textarea-bordered textarea w-full"
				rows="3"
				maxlength="1000"
				placeholder={m.problems_messagePlaceholder()}
				bind:value={message}></textarea>
		</div>

		{#if error}
			<div class="alert text-sm alert-error">{error}</div>
		{/if}

		<div class="modal-action">
			<button type="button" class="btn btn-ghost" onclick={onClose}>{m.action_cancel()}</button>
			<button type="submit" class="btn btn-primary" disabled={sending}>
				{#if sending}<Loader2 class="h-4 w-4 animate-spin" />{/if}
				{m.problems_send()}
			</button>
		</div>
	</form>
</ModalWrapper>

<script lang="ts">
	import { onMount } from 'svelte';
	import { Loader2 } from '@lucide/svelte';
	import * as m from '#lib/paraglide/messages.js';
	import { getLineup } from '#lib/api/index.js';
	import { scheduleRecording } from '#lib/api/recordings.js';
	import { FormInput } from '#lib/components/ui/form/index.js';
	import { ModalHeader, ModalWrapper } from '#lib/components/ui/modal/index.js';
	import type { ChannelLineupItemWithDetails } from '#lib/types/livetv.js';

	interface Props {
		onScheduled: () => Promise<void> | void;
		onClose: () => void;
	}

	let { onScheduled, onClose }: Props = $props();

	/** What `datetime-local` wants: this device's time, to the minute. */
	function localTime(time: number) {
		const date = new Date(time);
		return new Date(time - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
	}

	let channels = $state.raw<ChannelLineupItemWithDetails[]>([]);
	let lineupItemId = $state('');
	let title = $state('');
	let start = $state(localTime(Date.now()));
	let end = $state(localTime(Date.now() + 3_600_000));
	let saving = $state(false);
	let failure = $state('');

	const channel = $derived(channels.find(({ id }) => id === lineupItemId));

	onMount(async () => {
		try {
			channels = (await getLineup()).lineup ?? [];
		} catch (error) {
			failure = error instanceof Error ? error.message : String(error);
		}
	});

	async function submit(event: SubmitEvent) {
		event.preventDefault();
		saving = true;
		failure = '';
		try {
			await scheduleRecording({
				lineupItemId,
				title,
				startTime: new Date(start).toISOString(),
				endTime: new Date(end).toISOString()
			});
			await onScheduled();
			onClose();
		} catch (error) {
			failure = error instanceof Error ? error.message : String(error);
		} finally {
			saving = false;
		}
	}
</script>

<ModalWrapper open {onClose} maxWidth="md" labelledBy="record-channel-title">
	<ModalHeader id="record-channel-title" title={m.recordings_manual()} {onClose} />
	<form class="space-y-3" onsubmit={submit}>
		<label class="block">
			<span class="label-text">{m.recordings_channel()}</span>
			<select
				class="select-bordered select mt-1 w-full select-sm"
				required
				bind:value={lineupItemId}
			>
				{#each channels as option (option.id)}
					<option value={option.id}>{option.channelNumber} · {option.displayName}</option>
				{/each}
			</select>
		</label>
		<div class="grid gap-3 sm:grid-cols-2">
			<label class="block">
				<span class="label-text">{m.recordings_start()}</span>
				<input
					type="datetime-local"
					class="input-bordered input mt-1 w-full input-sm"
					required
					bind:value={start}
				/>
			</label>
			<label class="block">
				<span class="label-text">{m.recordings_end()}</span>
				<input
					type="datetime-local"
					class="input-bordered input mt-1 w-full input-sm"
					required
					min={start}
					bind:value={end}
				/>
			</label>
		</div>
		<FormInput
			id="record-channel-name"
			label={m.recordings_name()}
			placeholder={channel?.displayName}
			bind:value={title}
		/>
		{#if failure}
			<p class="text-sm text-error" role="alert">{failure}</p>
		{/if}
		<div class="modal-action">
			<button type="button" class="btn btn-ghost" onclick={onClose}>{m.action_cancel()}</button>
			<button class="btn btn-primary" disabled={saving || !lineupItemId}>
				{#if saving}<Loader2 class="h-4 w-4 animate-spin" />{/if}
				{m.recordings_record()}
			</button>
		</div>
	</form>
</ModalWrapper>

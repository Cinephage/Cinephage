<script lang="ts">
	import { CircleDot, CircleX, Repeat } from '@lucide/svelte';
	import * as m from '#lib/paraglide/messages.js';
	import { removeRecording, scheduleRecording } from '#lib/api/recordings.js';
	import { recordings } from '#lib/stores/recordings.svelte.js';
	import { toasts } from '#lib/stores/toast.svelte.js';
	import { resolvePath } from '#lib/utils/routing.js';
	import type { EpgProgram } from '#lib/types/livetv.js';

	interface Props {
		lineupItemId: string;
		program: EpgProgram;
		/** One icon, for a row of a list. */
		compact?: boolean;
	}

	let { lineupItemId, program, compact = false }: Props = $props();

	let working = $state(false);
	const recording = $derived(recordings.pending(lineupItemId, program.startTime));
	const over = $derived(Date.parse(program.endTime) <= Date.now());

	async function run(action: () => Promise<unknown>) {
		working = true;
		try {
			await action();
			await recordings.load();
		} catch (error) {
			toasts.error(error instanceof Error ? error.message : String(error));
		} finally {
			working = false;
		}
	}

	const record = (everyAiring: boolean) =>
		run(async () => {
			await scheduleRecording({ lineupItemId, programId: program.id, everyAiring });
			toasts.success(m.recordings_scheduled({ title: program.title }));
		});
	const cancel = () => run(() => removeRecording(recording!.id));
</script>

{#if !recordings.overview || over}
	<!-- Nothing to offer. -->
{:else if recording?.status === 'recording'}
	<a class="btn gap-1.5 btn-ghost text-error btn-sm" href={resolvePath('/livetv/recordings')}>
		<CircleDot class="h-4 w-4" />
		<span class={compact ? 'sr-only' : ''}>{m.recordings_now()}</span>
	</a>
{:else if recording}
	<button
		class="btn gap-1.5 btn-ghost text-error btn-sm"
		disabled={working}
		title={m.recordings_cancel()}
		onclick={cancel}
	>
		<CircleX class="h-4 w-4" />
		<span class={compact ? 'sr-only' : ''}>{m.recordings_cancel()}</span>
	</button>
{:else if !recordings.overview.settings.folder}
	{#if !compact}
		<a class="btn btn-ghost btn-sm" href={resolvePath('/livetv/recordings')}>
			{m.recordings_chooseFolder()}
		</a>
	{/if}
{:else}
	<button
		class="btn gap-1.5 btn-sm {compact ? 'btn-ghost' : 'btn-primary'}"
		disabled={working}
		title={m.recordings_record()}
		onclick={() => record(false)}
	>
		<CircleDot class="h-4 w-4" />
		<span class={compact ? 'sr-only' : ''}>{m.recordings_record()}</span>
	</button>
	{#if !compact}
		<button class="btn gap-1.5 btn-outline btn-sm" disabled={working} onclick={() => record(true)}>
			<Repeat class="h-4 w-4" />
			{m.recordings_recordAll()}
		</button>
	{/if}
{/if}

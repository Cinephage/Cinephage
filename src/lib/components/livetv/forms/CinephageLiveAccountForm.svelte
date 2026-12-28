<script lang="ts">
	import { Info } from '@lucide/svelte';
	import { SectionHeader } from '#lib/components/ui/modal/index.js';
	import * as m from '#lib/paraglide/messages.js';

	interface Props {
		name: string;
		plexStreamLimit: number | null;
		mode: 'add' | 'edit';
		onNameChange: (value: string) => void;
		onPlexStreamLimitChange: (value: number | null) => void;
	}

	let {
		name,
		plexStreamLimit,
		mode: _mode,
		onNameChange,
		onPlexStreamLimitChange
	}: Props = $props();
</script>

<div class="space-y-4">
	<!-- Name -->
	<div class="form-control">
		<label class="label py-1" for="cinephage-live-name">
			<span class="label-text">
				{m.livetv_account_name()}
				<span class="text-error">* </span>
			</span>
		</label>
		<input
			id="cinephage-live-name"
			type="text"
			class="input-bordered input input-sm"
			value={name}
			oninput={(e) => onNameChange(e.currentTarget.value)}
			placeholder={m.livetv_live_namePlaceholder()}
		/>
	</div>

	<SectionHeader title={m.common_settings()} />

	<div class="form-control">
		<label class="label py-1" for="cinephage-live-stream-limit">
			<span class="label-text">{m.livetv_form_account_simultaneousStreams()}</span>
		</label>
		<input
			id="cinephage-live-stream-limit"
			type="number"
			min="1"
			max="255"
			class="input-bordered input input-sm"
			value={plexStreamLimit ?? ''}
			onchange={(e) =>
				onPlexStreamLimitChange(
					e.currentTarget.value === '' ? null : Number(e.currentTarget.value)
				)}
		/>
		<div class="label py-1">
			<span class="label-text-alt text-xs">{m.livetv_form_account_simultaneousStreamsHint()}</span>
		</div>
	</div>

	<div class="flex items-start gap-2 rounded-lg bg-base-200 px-4 py-3 text-sm">
		<Info class="mt-0.5 h-4 w-4 shrink-0 text-base-content/60" />
		<span class="text-base-content/70">
			{m.livetv_live_intro()}
		</span>
	</div>
</div>

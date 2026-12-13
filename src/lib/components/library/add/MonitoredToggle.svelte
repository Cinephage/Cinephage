<script lang="ts">
	import { Eye } from '@lucide/svelte';
	import * as m from '#lib/paraglide/messages.js';

	interface Props {
		monitored: boolean;
		descYes: string;
		descNo: string;
		onInput?: () => void;
	}

	let { monitored = $bindable(), descYes, descNo, onInput }: Props = $props();
</script>

<label class="flex cursor-pointer items-start gap-4 py-2">
	<input
		type="checkbox"
		class="toggle mt-0.5 shrink-0 toggle-primary"
		bind:checked={monitored}
		onchange={() => onInput?.()}
	/>
	<div class="min-w-0">
		<span class="flex items-center gap-2 text-sm font-medium">
			<Eye class="h-4 w-4 shrink-0" />
			{m.common_monitored()}
		</span>
		<p class="text-xs text-base-content/60">
			{monitored ? descYes : descNo}
		</p>
	</div>
</label>

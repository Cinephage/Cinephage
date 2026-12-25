<script lang="ts">
	import { Search } from '@lucide/svelte';
	import * as m from '#lib/paraglide/messages.js';

	interface Props {
		searchOnAdd: boolean;
		descYes: string;
		descNo: string;
		onInput?: () => void;
	}

	let { searchOnAdd = $bindable(), descYes, descNo, onInput }: Props = $props();
</script>

<label class="flex cursor-pointer items-start gap-4 py-2">
	<input
		type="checkbox"
		class="toggle mt-0.5 shrink-0 toggle-success"
		bind:checked={searchOnAdd}
		onchange={() => onInput?.()}
	/>
	<div class="min-w-0">
		<span class="flex items-center gap-2 text-sm font-medium">
			<Search class="h-4 w-4 shrink-0" />
			{m.library_add_searchImmediately()}
		</span>
		<p class="text-xs text-base-content/60">
			{searchOnAdd ? descYes : descNo}
		</p>
	</div>
</label>

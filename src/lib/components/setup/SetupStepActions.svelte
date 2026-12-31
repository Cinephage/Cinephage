<script lang="ts">
	import { Loader2 } from '@lucide/svelte';
	import * as m from '#lib/paraglide/messages.js';

	interface Props {
		/** Nothing left to do here: the button moves on instead of offering to skip. */
		complete?: boolean;
		busy?: boolean;
		/** Label of the step's own action, when it has one at the bottom. */
		action?: string;
		/** The step's own action has nothing to work on yet. */
		actionDisabled?: boolean;
		onAction?: () => void;
		onBack?: () => void;
		onNext: () => void;
	}

	let {
		complete = false,
		busy = false,
		action,
		actionDisabled = false,
		onAction,
		onBack,
		onNext
	}: Props = $props();
</script>

<footer class="flex flex-wrap items-center gap-2 border-t border-base-300 pt-4">
	{#if onBack}
		<button type="button" class="btn btn-ghost" onclick={onBack} disabled={busy}>
			{m.setupAssistant_back()}
		</button>
	{/if}
	<div class="ml-auto flex flex-wrap gap-2">
		{#if complete}
			<button type="button" class="btn btn-primary" onclick={onNext} disabled={busy}>
				{m.setupAssistant_next()}
			</button>
		{:else}
			<button type="button" class="btn btn-ghost" onclick={onNext} disabled={busy}>
				{m.setupAssistant_skip()}
			</button>
			{#if action}
				<button
					type="button"
					class="btn btn-primary"
					onclick={onAction}
					disabled={busy || actionDisabled}
				>
					{#if busy}
						<Loader2 class="h-4 w-4 animate-spin" />
					{/if}
					{action}
				</button>
			{/if}
		{/if}
	</div>
</footer>

<script lang="ts">
	import type { Attachment } from 'svelte/attachments';
	import * as m from '#lib/paraglide/messages.js';

	/** A summary held to three lines, so that its length does not set the height of a page header. */
	let { text }: { text: string } = $props();

	let expanded = $state(false);
	let clipped = $state(false);

	$effect(() => {
		if (text) expanded = false;
	});

	// Measured, not guessed from the length: the number of lines depends on the width.
	const measure: Attachment<HTMLElement> = (node) => {
		void text;
		const update = () => {
			if (!expanded) clipped = node.scrollHeight > node.clientHeight + 1;
		};
		update();
		const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(update);
		observer?.observe(node);
		return () => observer?.disconnect();
	};
</script>

<div>
	<p
		{@attach measure}
		class={[
			'max-w-2xl text-base leading-relaxed text-base-content/90',
			!expanded && 'line-clamp-3'
		]}
	>
		{text}
	</p>
	{#if clipped}
		<button
			type="button"
			class="mt-1 text-sm text-primary"
			aria-expanded={expanded}
			onclick={() => (expanded = !expanded)}
		>
			{expanded ? m.common_readLess() : m.common_readMore()}
		</button>
	{/if}
</div>

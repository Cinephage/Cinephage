<script lang="ts">
	import * as m from '#lib/paraglide/messages.js';

	interface Props {
		/** Show the button once the page is scrolled further than this many pixels. */
		threshold?: number;
	}

	let { threshold = 300 }: Props = $props();

	let visible = $state(false);
</script>

<svelte:window
	onscroll={() => {
		visible = window.scrollY > threshold;
	}}
/>

{#if visible}
	<!-- Room for the last row to scroll clear of the button -->
	<div class="h-10" aria-hidden="true"></div>
	<!-- Below lg it moves up when a bottom bar (data-bottom-bar) is on screen -->
	<button
		class="btn fixed right-3 bottom-[max(0.75rem,env(safe-area-inset-bottom))] z-30 gap-1.5 opacity-80 shadow-lg transition-opacity btn-neutral btn-sm hover:opacity-100 sm:right-6 sm:bottom-6 max-lg:[body:has([data-bottom-bar])_&]:bottom-28"
		onclick={() => window.scrollTo({ top: 0, behavior: 'smooth' })}
		aria-label={m.common_scrollToTop()}
		title={m.common_scrollToTop()}
	>
		<svg class="h-3.5 w-3.5" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2">
			<path d="M8 12V4M4 8l4-4 4 4" />
		</svg>
	</button>
{/if}

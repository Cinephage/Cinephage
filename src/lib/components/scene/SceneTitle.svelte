<script lang="ts">
	import { titleSize } from './title-size.js';

	interface Props {
		title: string;
		year?: number | string | null;
		/** The page has one h1; a title inside a card is an h2. */
		tag?: 'h1' | 'h2';
	}

	let { title, year = null, tag = 'h1' }: Props = $props();

	const size = $derived(titleSize(title));
</script>

<div class="@container">
	<svelte:element
		this={tag}
		class="scene-title"
		style:--title-size="{size.rem}rem"
		style:--title-word={size.longestWord}
	>
		{title}
		{#if year}
			<span class="text-[0.6em] font-normal text-base-content/65">({year})</span>
		{/if}
	</svelte:element>
</div>

<style>
	/* The heading font is drawn larger than its size (see layout.css), so 1.16 is tight. */
	.scene-title {
		font-family: var(--font-display);
		font-size: clamp(
			1.75rem,
			min(var(--title-size), calc(100cqi / (var(--title-word) * 0.56))),
			5rem
		);
		font-weight: 800;
		line-height: 1.16;
		letter-spacing: -0.005em;
		text-wrap: balance;
		overflow-wrap: break-word;
	}

	@media (width < 48rem) {
		.scene-title {
			font-size: clamp(
				1.75rem,
				min(calc(var(--title-size) * 0.72), calc(100cqi / (var(--title-word) * 0.56))),
				3.4rem
			);
		}
	}
</style>

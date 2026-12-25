<script lang="ts">
	import { albumPlaceholderHue } from '#lib/utils/album-placeholder.js';

	/**
	 * Stands in for a missing album cover: the title itself, stylised over a
	 * color keyed off the title, instead of a blank tile or a generic disc icon.
	 */
	interface Props {
		title: string;
		/** Tailwind text-size utility; the box sizes wildly across callers. */
		textClass?: string;
	}

	let { title, textClass = 'text-xs' }: Props = $props();

	const hue = $derived(albumPlaceholderHue(title || '?'));
</script>

<div
	class="flex h-full w-full items-center justify-center overflow-hidden p-2 text-center"
	style="background-color: hsl({hue} 42% 30%);"
>
	<span class="line-clamp-4 font-semibold break-words text-white/90 {textClass}">
		{title || '?'}
	</span>
</div>

<script lang="ts">
	import { fromAction } from 'svelte/attachments';
	import { withBase } from '#lib/paths.js';
	import { imageError } from '#lib/actions/image-error.js';
	import AlbumCoverPlaceholder from './AlbumCoverPlaceholder.svelte';

	/**
	 * An album's cover, with the fallback every surface needs.
	 *
	 * `hasCover` is optimistic: it is true when a local file exists *or* when the
	 * album has a MusicBrainz release the Cover Art Archive might know. A
	 * stream-backed album whose release has no archived image therefore 404s, so
	 * the image is swapped for the title placeholder instead of the browser's
	 * broken glyph. `use:imageError` is the action, not `onerror`, because the
	 * CSP here refuses inline handlers on server-rendered markup.
	 */
	interface Props {
		albumId: string;
		/** Optimistic: true also when only MusicBrainz might have art. */
		hasCover?: boolean;
		alt?: string;
		/** Text size of the fallback placeholder; the parent sizes the box. */
		placeholderTextClass?: string;
		lazy?: boolean;
	}

	let {
		albumId,
		hasCover = false,
		alt = '',
		placeholderTextClass = 'text-xs',
		lazy = true
	}: Props = $props();

	let failed = $state(false);
	const showImage = $derived(hasCover && !failed);
</script>

{#if showImage}
	<img
		src={withBase(`/api/music/albums/${albumId}/cover`)}
		{alt}
		class="h-full w-full object-cover"
		loading={lazy ? 'lazy' : 'eager'}
		{@attach fromAction(imageError, () => () => (failed = true))}
	/>
{:else}
	<AlbumCoverPlaceholder title={alt} textClass={placeholderTextClass} />
{/if}

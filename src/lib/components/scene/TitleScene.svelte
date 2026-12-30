<!-- What a title page shows around its header: the picture behind it, and its colour on the page. -->
<script lang="ts">
	import { withBase } from '#lib/paths.js';
	import { layoutState } from '#lib/layout.svelte.js';
	import { filmColor, tmdbPicture } from './film-color.js';
	import SceneBackdrop from './SceneBackdrop.svelte';

	interface Props {
		backdropPath?: string | null;
		posterPath?: string | null;
		/** Covers or photos, for music and people: see SceneBackdrop. */
		covers?: (string | null)[];
	}

	let { backdropPath = null, posterPath = null, covers = [] }: Props = $props();

	const colorSource = $derived.by(() => {
		if (posterPath) return tmdbPicture(posterPath, 'w92');
		if (backdropPath) return tmdbPicture(backdropPath, 'w300');
		const cover = covers.find((url) => url !== null);
		return cover ? withBase(cover) : null;
	});

	$effect(() => {
		if (!colorSource) return;
		let left = false;
		void filmColor(colorSource).then((color) => {
			if (!left) layoutState.filmColor = color;
		});
		return () => {
			left = true;
			layoutState.filmColor = null;
		};
	});
</script>

<SceneBackdrop path={backdropPath} {covers} variant="title" />

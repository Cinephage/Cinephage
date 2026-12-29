<!--
	A wide picture that fades into the page, with no frame around it. It is placed
	against the nearest positioned ancestor: the page area of the root layout, or a card.
	What comes after it must be positioned (`relative`) to show above it.
-->
<script lang="ts">
	import { withBase } from '#lib/paths.js';
	import { tmdbPicture } from './film-color.js';

	interface Props {
		/** TMDB path of a backdrop. */
		path?: string | null;
		/** Covers or photos, shown blurred, for what has no backdrop. The second one
		 *  shows when the first does not load. */
		covers?: (string | null)[];
		/** `title`: behind a title page. `home`: behind the home page. `card`: inside a card. */
		variant: 'title' | 'home' | 'card';
		class?: string;
	}

	let { path = null, covers = [], variant, class: className = '' }: Props = $props();

	const coverImages = $derived(
		covers
			.filter((url) => url !== null)
			.map((url) => `url("${withBase(url).replace(/["\\\n]/g, encodeURIComponent)}")`)
			.join(', ')
	);
</script>

{#if path || coverImages}
	<div class={['scene', variant, className]} aria-hidden="true">
		<div class="fade">
			{#if path}
				<img
					src={tmdbPicture(path, 'w1280')}
					srcset="{tmdbPicture(path, 'w1280')} 1280w, {tmdbPicture(path, 'original')} 1920w"
					sizes="(width >= 64rem) calc(100vw - 16rem), 100vw"
					alt=""
				/>
			{:else}
				<div class="cover" style:background-image={coverImages}></div>
			{/if}
		</div>
	</div>
{/if}

<style>
	.scene {
		position: absolute;
		inset: 0 0 auto;
		overflow: hidden;
		pointer-events: none;
		/* Faint where the text is, so that it reads over a white picture too. */
		--beside-text: linear-gradient(
			to right,
			transparent var(--from),
			rgb(0 0 0 / 0.16) var(--middle),
			rgb(0 0 0 / 0.36) var(--text-end),
			#000 var(--to)
		);
	}

	.fade {
		position: absolute;
		inset: 0;
		mask-image: linear-gradient(to bottom, #000 45%, transparent), var(--beside-text);
		mask-composite: intersect;
	}

	img,
	.cover {
		width: 100%;
		height: 100%;
		object-fit: cover;
	}

	.cover {
		background-position: center;
		background-size: cover;
		filter: blur(24px);
		transform: scale(1.15);
		opacity: 0.7;
	}

	/* Keeps the buttons at the top of the page readable over a bright picture. */
	.scene:not(.card)::after {
		content: '';
		position: absolute;
		inset: 0 0 auto;
		height: 8rem;
		background: linear-gradient(
			to bottom,
			color-mix(in oklab, var(--color-base-100) 88%, transparent) 30%,
			transparent
		);
	}

	.home {
		height: 36rem;
		--from: 4%;
		--middle: 32%;
		--text-end: 50%;
		--to: 72%;
	}

	.home img,
	.card img {
		object-position: 50% 22%;
	}

	.title {
		height: 40rem;
		--from: 28%;
		--middle: 50%;
		--text-end: 70%;
		--to: 86%;
	}

	/* The text goes up to the right edge until the facts fit beside it. */
	@media (width < 80rem) {
		/* Here the buttons of the home page wrap under its name. */
		.scene.home::after {
			height: 13rem;
			background: linear-gradient(
				to bottom,
				color-mix(in oklab, var(--color-base-100) 88%, transparent) 65%,
				transparent
			);
		}

		.title {
			--text-end: 88%;
			--to: 170%;
		}
	}

	/* A blurred cover has nothing to look at: only its light. */
	.title:has(.cover) {
		height: 30rem;
	}

	/* The picture keeps its shape and moves to the right, away from the poster. */
	.title img {
		position: absolute;
		left: 26%;
		top: 0;
		margin-top: -7%;
		height: auto;
		min-height: 115%;
		aspect-ratio: 16 / 9;
	}

	.card {
		inset: 0;
		--from: 8%;
		--middle: 40%;
		--text-end: 62%;
		--to: 90%;
	}

	.card .fade {
		mask-image: var(--beside-text);
	}

	/* Below the bar that replaces the sidebar. */
	@media (width < 64rem) {
		.home,
		.title {
			top: 4rem;
		}
	}

	/* On a phone the picture is above the text instead of beside it. */
	@media (width < 48rem) {
		.cover {
			opacity: 0.45;
		}

		.title {
			top: 3.5rem;
			height: 62vw;
		}

		.title img {
			left: 0;
			margin-top: 0;
			height: 100%;
			min-height: 0;
		}

		.card {
			inset: 0 0 auto;
			height: 56vw;
		}

		.fade {
			mask-image: linear-gradient(to bottom, #000 35%, transparent);
		}

		.card .fade {
			mask-image: linear-gradient(to bottom, #000 25%, transparent 88%);
		}
	}
</style>

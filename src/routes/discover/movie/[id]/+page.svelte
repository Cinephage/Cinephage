<script lang="ts">
	import TitleScene from '#lib/components/scene/TitleScene.svelte';
	import { withBase } from '#lib/paths.js';
	import { resolvePath } from '#lib/utils/routing.js';
	import * as m from '#lib/paraglide/messages.js';
	import type { PageData } from './$types';
	import MediaHero from '#lib/components/tmdb/MediaHero.svelte';
	import PersonCard from '#lib/components/tmdb/PersonCard.svelte';
	import SectionRow from '#lib/components/discover/SectionRow.svelte';
	import { ArrowLeft } from '@lucide/svelte';
	import { NotificationBell } from '#lib/components/requests/index.js';

	let { data }: { data: PageData } = $props();

	// Only admins add content from Discover.
	const isAdminUser = $derived(data.user?.role === 'admin');

	function goBack(e: MouseEvent) {
		e.preventDefault();
		if (window.history.length > 1) window.history.back();
		else window.location.href = withBase('/discover');
	}

	// The picture of the page ends behind its first row, the cast.
	const belowPicture = $derived((data.movie?.credits.cast.length ?? 0) > 0);
</script>

<svelte:head>
	<title>{m.discover_movie_pageTitle({ title: data.movie.title })}</title>
</svelte:head>

{#if data.hasBlockedKeywords}
	<div class="flex min-h-[60vh] flex-col items-center justify-center px-4 text-center">
		<h1 class="text-3xl font-bold">{data.movie.title}</h1>
		<p class="mt-4 text-base-content/70">
			{m.discover_blockedKeywords()}
		</p>
		{#if data.blockedKeywords.length > 0}
			<div class="mt-3 flex flex-wrap justify-center gap-1.5">
				{#each data.blockedKeywords as keyword (keyword)}
					<span class="badge badge-outline badge-sm badge-error">{keyword}</span>
				{/each}
			</div>
		{/if}
		<div class="mt-6 flex gap-4">
			<a href={resolvePath('/settings/blocklist/blocked-keywords')} class="btn btn-outline btn-sm">
				{m.discover_manageKeywords()}
			</a>
			<a href={resolvePath('/discover')} class="btn btn-primary btn-sm"> {m.discover_back()} </a>
		</div>
	</div>
{:else}
	<TitleScene backdropPath={data.movie.backdrop_path} posterPath={data.movie.poster_path} />

	<div class="relative flex w-full flex-col gap-12 px-4 pb-20 lg:px-8">
		<!-- Hero Section -->
		<div class="flex flex-col gap-3">
			<div class="flex items-center justify-between">
				<a
					href={resolvePath('/discover')}
					onclick={goBack}
					class="btn -ml-2 w-fit gap-1.5 btn-ghost btn-sm"
				>
					<ArrowLeft class="h-4 w-4" />
					{m.action_back()}
				</a>
				<!-- Desktop only: mobile already has a bell inline in its own
				     app-bar header (see root +layout.svelte). -->
				<div class="hidden items-center lg:flex">
					<div class="mx-1 h-7 w-px bg-base-content/15"></div>
					<NotificationBell />
				</div>
			</div>
			<MediaHero item={data.movie} readOnly={!isAdminUser} requestState={data.requestState} />
		</div>

		<!-- Cast Section -->
		{#if data.movie.credits.cast.length > 0}
			<SectionRow
				title={m.discover_movie_topCast()}
				items={data.movie.credits.cast.slice(0, 15)}
				getItemKey={(person) => person.credit_id}
				itemClass="w-[30vw] sm:w-36 md:w-44"
			>
				{#snippet cardSnippet(person)}
					<PersonCard {person} />
				{/snippet}
			</SectionRow>
		{/if}

		<!-- Collection Section -->
		{#if data.collection && data.collection.parts}
			<SectionRow
				onPlainPage={belowPicture}
				title={data.collection.name}
				items={data.collection.parts.sort(
					(a, b) => new Date(a.release_date).getTime() - new Date(b.release_date).getTime()
				)}
			/>
		{/if}

		<!-- Recommendations -->
		{#if data.movie.recommendations.results.length > 0}
			<SectionRow
				onPlainPage={belowPicture}
				title={m.discover_movie_recommendations()}
				items={data.movie.recommendations.results}
				endpoint={`movie/${data.movie.id}/recommendations`}
			/>
		{/if}

		<!-- Similar -->
		{#if data.movie.similar.results.length > 0}
			<SectionRow
				onPlainPage={belowPicture}
				title={m.discover_movie_similarTitles()}
				items={data.movie.similar.results}
				endpoint={`movie/${data.movie.id}/similar`}
			/>
		{/if}
	</div>
{/if}

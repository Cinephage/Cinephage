<script lang="ts">
	import TitleScene from '#lib/components/scene/TitleScene.svelte';
	import { withBase } from '#lib/paths.js';
	import { resolvePath } from '#lib/utils/routing.js';
	import * as m from '#lib/paraglide/messages.js';
	import type { PageData } from './$types';
	import MediaHero from '#lib/components/tmdb/MediaHero.svelte';
	import PersonCard from '#lib/components/tmdb/PersonCard.svelte';
	import SeasonList from '#lib/components/tmdb/SeasonList.svelte';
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
	const belowPicture = $derived((data.tv?.credits.cast.length ?? 0) > 0);
</script>

<svelte:head>
	<title>{m.discover_tv_pageTitle({ name: data.tv.name })}</title>
</svelte:head>

{#if data.hasBlockedKeywords}
	<div class="flex min-h-[60vh] flex-col items-center justify-center px-4 text-center">
		<h1 class="text-3xl font-bold">{data.tv.name}</h1>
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
	<TitleScene backdropPath={data.tv.backdrop_path} posterPath={data.tv.poster_path} />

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
			<MediaHero item={data.tv} readOnly={!isAdminUser} requestState={data.requestState} />
		</div>

		<!-- Cast Section -->
		{#if data.tv.credits.cast.length > 0}
			<SectionRow
				title={m.discover_tv_topCast()}
				items={data.tv.credits.cast.slice(0, 15)}
				getItemKey={(person) => person.credit_id}
				itemClass="w-[30vw] sm:w-36 md:w-44"
			>
				{#snippet cardSnippet(person)}
					<PersonCard {person} />
				{/snippet}
			</SectionRow>
		{/if}

		<!-- Seasons Section -->
		{#if data.tv.seasons.length > 0}
			<section>
				<h2 class="mb-6 text-2xl font-bold">{m.discover_tv_seasons()}</h2>
				<SeasonList seasons={data.tv.seasons} />
			</section>
		{/if}

		<!-- Recommendations -->
		{#if data.tv.recommendations.results.length > 0}
			<SectionRow
				onPlainPage={belowPicture}
				title={m.discover_tv_recommendations()}
				items={data.tv.recommendations.results}
				endpoint={`tv/${data.tv.id}/recommendations`}
			/>
		{/if}

		<!-- Similar -->
		{#if data.tv.similar.results.length > 0}
			<SectionRow
				onPlainPage={belowPicture}
				title={m.discover_tv_similarTitles()}
				items={data.tv.similar.results}
				endpoint={`tv/${data.tv.id}/similar`}
			/>
		{/if}
	</div>
{/if}

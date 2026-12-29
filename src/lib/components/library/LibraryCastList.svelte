<script lang="ts">
	import type { CastMember } from '#lib/types/tmdb.js';
	import { resolvePath } from '#lib/utils/routing.js';
	import TmdbImage from '#lib/components/tmdb/TmdbImage.svelte';
	import * as m from '#lib/paraglide/messages.js';

	/** Actors shown on a library page; the discover page lists the full cast. */
	const MAX_ACTORS = 14;

	let { cast }: { cast: CastMember[] } = $props();
</script>

<div>
	<div class="mb-2 text-sm text-base-content/60">{m.livetv_epgGuide_cast()}</div>
	<div class="flex gap-3 overflow-x-auto pb-1">
		{#each cast.slice(0, MAX_ACTORS) as actor (actor.credit_id)}
			<a
				href={resolvePath(`/discover/person/${actor.id}`)}
				class="group flex w-16 shrink-0 flex-col items-center gap-1.5"
			>
				<div class="h-14 w-14 overflow-hidden rounded-full bg-base-300">
					{#if actor.profile_path}
						<TmdbImage
							path={actor.profile_path}
							size="w185"
							alt=""
							class="h-full w-full object-cover transition-transform duration-300 group-hover:scale-105"
						/>
					{:else}
						<div
							class="flex h-full w-full items-center justify-center text-lg text-base-content/30"
						>
							{actor.name.charAt(0)}
						</div>
					{/if}
				</div>
				<div class="text-center">
					<div
						class="line-clamp-2 text-xs leading-tight font-medium group-hover:text-primary group-focus-visible:text-primary"
					>
						{actor.name}
					</div>
					{#if actor.character}
						<div class="line-clamp-1 text-xs leading-tight text-base-content/50">
							{actor.character}
						</div>
					{/if}
				</div>
			</a>
		{/each}
	</div>
</div>

<script lang="ts">
	import type { CrewMember, Creator } from '#lib/types/tmdb.js';
	import * as m from '#lib/paraglide/messages.js';
	import { resolvePath } from '#lib/utils/routing.js';

	let {
		crew = [],
		creators = [],
		showJobs = ['Director', 'Writer', 'Screenplay', 'Story']
	}: {
		crew?: CrewMember[];
		creators?: Creator[];
		showJobs?: string[];
	} = $props();

	const JOB_LABELS: Record<string, () => string> = {
		Director: m.livetv_epgGuide_director,
		Writer: m.tmdb_crewList_writer
	};

	// Group crew by job, limit to 2 per role
	const groupedCrew = $derived.by(() => {
		const groups: Record<string, CrewMember[]> = {};
		for (const member of crew) {
			if (showJobs.includes(member.job)) {
				const jobLabel =
					member.job === 'Screenplay' || member.job === 'Story' ? 'Writer' : member.job;
				if (!groups[jobLabel]) groups[jobLabel] = [];
				// Avoid duplicates (same person with multiple credits)
				if (groups[jobLabel].length < 3 && !groups[jobLabel].some((m) => m.id === member.id)) {
					groups[jobLabel].push(member);
				}
			}
		}
		return groups;
	});

	const hasContent = $derived(creators.length > 0 || Object.keys(groupedCrew).length > 0);
</script>

<!-- The crew tab holds behind-the-camera work; the page opens on acting roles. -->
{#snippet personLinks(people: { id: number; name: string }[])}
	{#each people as person, index (person.id)}
		{index > 0 ? ', ' : ''}<a
			href={resolvePath(`/discover/person/${person.id}?tab=crew`)}
			class="link link-hover hover:text-primary focus-visible:text-primary"
		>
			{person.name}
		</a>
	{/each}
{/snippet}

{#if hasContent}
	<div class="flex flex-wrap gap-x-6 gap-y-2 text-sm">
		{#if creators.length > 0}
			<div class="flex items-center gap-2">
				<span class="text-base-content/60">{m.tmdb_crewList_createdBy()}</span>
				<span class="font-medium text-base-content">
					{@render personLinks(creators)}
				</span>
			</div>
		{/if}

		{#each Object.entries(groupedCrew) as [job, members] (job)}
			<div class="flex items-center gap-2">
				<span class="text-base-content/60">{JOB_LABELS[job]?.() ?? job}</span>
				<span class="font-medium text-base-content">
					{@render personLinks(members)}
				</span>
			</div>
		{/each}
	</div>
{/if}

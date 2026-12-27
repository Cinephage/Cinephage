<script lang="ts">
	import { refreshAll } from '$app/navigation';
	import { Info } from '@lucide/svelte';
	import { answerNewFormatScores } from '#lib/api/settings.js';
	import * as m from '#lib/paraglide/messages.js';
	import { toasts } from '#lib/stores/toast.svelte.js';

	interface Props {
		offer: {
			profileId: string;
			profileName: string;
			scores: { id: string; name: string; score: number; isBanned: boolean }[];
		};
	}

	let { offer }: Props = $props();
	let saving = $state(false);

	async function answer(accept: boolean) {
		saving = true;
		try {
			await answerNewFormatScores(
				offer.profileId,
				offer.scores.map(({ id }) => id),
				accept
			);
			await refreshAll();
		} catch (e) {
			toasts.error(e instanceof Error ? e.message : m.profiles_newScores_failed());
		} finally {
			saving = false;
		}
	}
</script>

<section
	class="alert items-start"
	aria-label={m.profiles_newScores_title({ name: offer.profileName })}
>
	<Info class="h-5 w-5 shrink-0" aria-hidden="true" />
	<div class="min-w-0 space-y-2">
		<h2 class="font-semibold">{m.profiles_newScores_title({ name: offer.profileName })}</h2>
		<p class="text-sm">{m.profiles_newScores_description()}</p>
		<details class="text-sm">
			<summary class="cursor-pointer">
				{m.profiles_newScores_show({ count: offer.scores.length })}
			</summary>
			<ul class="mt-2 max-h-60 space-y-1 overflow-y-auto">
				{#each offer.scores as format (format.id)}
					<li class="flex justify-between gap-4">
						<span class="wrap-break-word">{format.name}</span>
						<span class="font-mono">
							{format.isBanned
								? m.profiles_newScores_banned()
								: `${format.score > 0 ? '+' : ''}${format.score}`}
						</span>
					</li>
				{/each}
			</ul>
		</details>
		<div class="flex flex-wrap gap-2">
			<button class="btn btn-primary btn-sm" disabled={saving} onclick={() => answer(true)}>
				{m.profiles_newScores_accept()}
			</button>
			<button class="btn btn-ghost btn-sm" disabled={saving} onclick={() => answer(false)}>
				{m.profiles_newScores_decline()}
			</button>
		</div>
	</div>
</section>

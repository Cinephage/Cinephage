<script lang="ts">
	import * as m from '#lib/paraglide/messages.js';
	import { resolve } from '$app/paths';
	import { invalidateAll } from '$app/navigation';
	import { Disc3, RefreshCw, Sparkles, SlidersHorizontal, Upload } from '@lucide/svelte';
	import type { PageData } from './$types.js';

	let { data }: { data: PageData } = $props();

	let busy = $state<'regenerate' | 'deliver' | 'save' | null>(null);
	let notice = $state<string | null>(null);
	let openSettings = $state(false);
	// Only the user's edit is state; the view derives from the saved settings, so a
	// reload after saving shows the values the server actually stored.
	let draft = $state<typeof data.settings | null>(null);
	const form = $derived(draft ?? data.settings);

	const totals = $derived(
		data.mixes.reduce(
			(acc, mix) => {
				for (const item of mix.items) {
					if (item.bucket === 'familiar') acc.familiar++;
					else if (item.bucket === 'novel') acc.novel++;
					else acc.explore++;
				}
				return acc;
			},
			{ familiar: 0, novel: 0, explore: 0 }
		)
	);

	function bucketCount(mix: PageData['mixes'][number], bucket: string): number {
		return mix.items.filter((item) => item.bucket === bucket).length;
	}

	function reason(item: PageData['mixes'][number]['items'][number]): string {
		if (item.bucket === 'familiar') return m.music_mixesReasonFamiliar();
		if (item.bucket === 'novel') return m.music_mixesReasonNovel();
		return item.reasonGenre
			? m.music_mixesReasonGenre({ genre: item.reasonGenre })
			: m.music_mixesReasonExplore();
	}

	async function run(action: 'regenerate' | 'deliver') {
		busy = action;
		notice = null;
		try {
			const response = await fetch('/api/music/mixes', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ action })
			});
			const body = await response.json();
			if (!response.ok) {
				notice = body?.error ?? m.music_mixesFailed();
				return;
			}
			notice =
				action === 'deliver'
					? m.music_mixesDelivered({ count: body.delivered ?? 0 })
					: m.music_mixesGenerated({ mixes: body.mixes ?? 0, tracks: body.tracks ?? 0 });
			if (Array.isArray(body.errors) && body.errors.length > 0) {
				notice = `${notice} — ${body.errors[0]}`;
			}
			await invalidateAll();
			draft = null;
		} finally {
			busy = null;
		}
	}

	async function saveSettings() {
		busy = 'save';
		notice = null;
		try {
			const response = await fetch('/api/music/mixes/settings', {
				method: 'PATCH',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify(form)
			});
			if (!response.ok) {
				notice = m.music_mixesFailed();
				return;
			}
			notice = m.music_mixesSaved();
			await invalidateAll();
		} finally {
			busy = null;
		}
	}
</script>

<svelte:head>
	<title>{m.music_mixesTitle()} - Cinephage</title>
</svelte:head>

<div class="mx-auto max-w-6xl space-y-6 p-4 lg:p-8">
	<header class="flex flex-wrap items-start justify-between gap-4">
		<div class="flex items-center gap-3">
			<div class="rounded-lg bg-primary/10 p-2">
				<Sparkles class="h-6 w-6 text-primary" />
			</div>
			<div>
				<h1 class="text-2xl font-bold">{m.music_mixesTitle()}</h1>
				<p class="text-sm text-base-content/60">{m.music_mixesHint()}</p>
			</div>
		</div>

		{#if data.isAdmin}
			<div class="flex flex-wrap items-center gap-2">
				<button
					class="btn btn-ghost btn-sm"
					onclick={() => (openSettings = !openSettings)}
					type="button"
				>
					<SlidersHorizontal class="h-4 w-4" />
					{m.music_mixesSettings()}
				</button>
				<button
					class="btn btn-outline btn-sm"
					onclick={() => run('deliver')}
					disabled={busy !== null}
					type="button"
				>
					<Upload class="h-4 w-4" />
					{m.music_mixesDeliver()}
				</button>
				<button
					class="btn btn-primary btn-sm"
					onclick={() => run('regenerate')}
					disabled={busy !== null}
					type="button"
				>
					<RefreshCw class={busy === 'regenerate' ? 'h-4 w-4 animate-spin' : 'h-4 w-4'} />
					{busy === 'regenerate' ? m.music_mixesRegenerating() : m.music_mixesRegenerate()}
				</button>
			</div>
		{/if}
	</header>

	<div class="flex flex-wrap items-center gap-x-6 gap-y-1 text-sm text-base-content/60">
		<span>{m.music_mixesPlayable({ count: data.playableTracks })}</span>
		{#if data.mixes.length > 0}
			<span class="text-base-content/80">
				{m.music_mixesBucketSummary({
					familiar: totals.familiar,
					novel: totals.novel,
					explore: totals.explore
				})}
			</span>
		{/if}
	</div>

	{#if notice}
		<div class="alert py-2 text-sm alert-info">{notice}</div>
	{/if}

	{#if openSettings && data.isAdmin}
		<section class="card bg-base-200">
			<div class="card-body gap-4">
				<h2 class="card-title text-base">{m.music_mixesSettings()}</h2>
				<div class="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
					<label class="form-control">
						<span class="label-text text-xs">{m.music_mixesMixCount()}</span>
						<input
							class="input-bordered input input-sm"
							type="number"
							min="1"
							max="12"
							value={form.mixCount}
							oninput={(event) =>
								(draft = { ...form, mixCount: Number(event.currentTarget.value) })}
						/>
					</label>
					<label class="form-control">
						<span class="label-text text-xs">{m.music_mixesLength()}</span>
						<input
							class="input-bordered input input-sm"
							type="number"
							min="5"
							max="100"
							value={form.tracksPerMix}
							oninput={(event) =>
								(draft = { ...form, tracksPerMix: Number(event.currentTarget.value) })}
						/>
					</label>
					<label class="form-control">
						<span class="label-text text-xs">{m.music_mixesFamiliar()}</span>
						<input
							class="input-bordered input input-sm"
							type="number"
							min="0"
							max="100"
							value={Math.round(form.familiarShare * 100)}
							oninput={(event) =>
								(draft = { ...form, familiarShare: Number(event.currentTarget.value) / 100 })}
						/>
					</label>
					<label class="form-control">
						<span class="label-text text-xs">{m.music_mixesNovel()}</span>
						<input
							class="input-bordered input input-sm"
							type="number"
							min="0"
							max="100"
							value={Math.round(form.novelShare * 100)}
							oninput={(event) =>
								(draft = { ...form, novelShare: Number(event.currentTarget.value) / 100 })}
						/>
					</label>
					<label class="form-control">
						<span class="label-text text-xs">{m.music_mixesExplore()}</span>
						<input
							class="input-bordered input input-sm"
							type="number"
							min="0"
							max="100"
							value={Math.round(form.exploreShare * 100)}
							oninput={(event) =>
								(draft = { ...form, exploreShare: Number(event.currentTarget.value) / 100 })}
						/>
					</label>
					<label class="form-control">
						<span class="label-text text-xs">{m.music_mixesArtistCap()}</span>
						<input
							class="input-bordered input input-sm"
							type="number"
							min="1"
							max="50"
							value={form.maxTracksPerArtist}
							oninput={(event) =>
								(draft = { ...form, maxTracksPerArtist: Number(event.currentTarget.value) })}
						/>
					</label>
					<label class="flex items-center gap-2 pt-5 text-sm">
						<input
							class="checkbox checkbox-sm"
							type="checkbox"
							checked={form.deliver}
							onchange={(event) => (draft = { ...form, deliver: event.currentTarget.checked })}
						/>
						{m.music_mixesAutoDeliver()}
					</label>
					<label class="flex items-center gap-2 pt-5 text-sm">
						<input
							class="checkbox checkbox-sm"
							type="checkbox"
							checked={form.enabled}
							onchange={(event) => (draft = { ...form, enabled: event.currentTarget.checked })}
						/>
						{m.music_mixesEnabled()}
					</label>
				</div>
				<p class="text-xs text-base-content/50">{m.music_mixesSharesHint()}</p>
				<div class="flex justify-end">
					<button
						class="btn btn-primary btn-sm"
						onclick={saveSettings}
						disabled={busy !== null}
						type="button"
					>
						{busy === 'save' ? m.music_mixesSaving() : m.music_mixesSave()}
					</button>
				</div>
			</div>
		</section>
	{/if}

	{#if data.mixes.length === 0}
		<div class="card bg-base-200">
			<div class="card-body items-center py-12 text-center">
				<Disc3 class="h-12 w-12 text-base-content/20" />
				<p class="text-base-content/60">{m.music_mixesEmpty()}</p>
				<p class="max-w-md text-sm text-base-content/50">{m.music_mixesEmptyHint()}</p>
				{#if data.isAdmin}
					<button class="btn btn-primary btn-sm" onclick={() => run('regenerate')} type="button">
						{m.music_mixesRegenerate()}
					</button>
				{/if}
			</div>
		</div>
	{:else}
		<div class="grid gap-4 lg:grid-cols-2">
			{#each data.mixes as mix (mix.id)}
				<section class="card bg-base-200">
					<div class="card-body gap-3">
						<div class="flex items-start justify-between gap-3">
							<div class="min-w-0">
								<h2 class="truncate text-lg font-semibold">{mix.name}</h2>
								<p class="truncate text-sm text-base-content/60">{mix.subtitle}</p>
							</div>
							<div class="flex shrink-0 items-center gap-2">
								{#if mix.playlistId}
									<span class="badge badge-sm badge-success">{m.music_mixesInServer()}</span>
								{:else}
									<span class="badge badge-ghost badge-sm">{m.music_mixesLocalOnly()}</span>
								{/if}
								<span class="badge badge-outline badge-sm">
									{m.music_mixesTrackCount({ count: mix.items.length })}
								</span>
							</div>
						</div>

						<div class="flex flex-wrap gap-2 text-xs">
							<span class="badge badge-outline badge-primary">
								{m.music_mixesBucketFamiliar({ count: bucketCount(mix, 'familiar') })}
							</span>
							<span class="badge badge-outline badge-secondary">
								{m.music_mixesBucketNovel({ count: bucketCount(mix, 'novel') })}
							</span>
							<span class="badge badge-outline badge-accent">
								{m.music_mixesBucketExplore({ count: bucketCount(mix, 'explore') })}
							</span>
						</div>

						<details class="group">
							<summary class="cursor-pointer text-sm text-base-content/60 hover:text-base-content">
								{m.music_mixesShowTracks()}
							</summary>
							<ol class="mt-2 max-h-96 space-y-1 overflow-y-auto pr-1">
								{#each mix.items as item (item.trackId)}
									<li class="flex items-start gap-2 rounded px-1 py-1 hover:bg-base-300/40">
										<span class="w-6 shrink-0 text-right text-xs text-base-content/40">
											{item.position + 1}
										</span>
										<div class="min-w-0 flex-1">
											<p class="truncate text-sm">{item.title}</p>
											<p class="truncate text-xs text-base-content/50">
												{item.artistName} · {item.albumTitle}
											</p>
										</div>
										<span
											class="shrink-0 text-right text-[11px] text-base-content/40"
											title={reason(item)}
										>
											{reason(item)}
										</span>
									</li>
								{/each}
							</ol>
						</details>

						<div class="flex items-center justify-between text-xs text-base-content/40">
							<span
								>{m.music_mixesGeneratedAt({
									when: new Date(mix.generatedAt).toLocaleString()
								})}</span
							>
							<a href={resolve('library/music')} class="link link-hover">
								{m.nav_music()}
							</a>
						</div>
					</div>
				</section>
			{/each}
		</div>
	{/if}
</div>

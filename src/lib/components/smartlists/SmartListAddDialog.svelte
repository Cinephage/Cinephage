<script lang="ts">
	import ModalWrapper from '#lib/components/ui/modal/ModalWrapper.svelte';
	import ModalHeader from '#lib/components/ui/modal/ModalHeader.svelte';
	import { Disc3, Library, Loader2, Music2 } from '@lucide/svelte';
	import * as m from '#lib/paraglide/messages.js';
	import type { MusicAddScope } from '#lib/validation/schemas.js';

	interface AddChoiceItem {
		title: string;
		artistName?: string | null;
		musicItemKind?: string | null;
		releaseGroupMbid?: string | null;
		artistMbid?: string | null;
		/** Release-group id for an album item, so the artist can be resolved. */
		mbid?: string | null;
		/** Album, EP, Single…; picks the release wording. */
		primaryType?: string | null;
	}

	interface Props {
		open: boolean;
		item: AddChoiceItem | null;
		/** The scope being added right now; every choice stays disabled meanwhile. */
		busyScope: MusicAddScope | null;
		onSelect: (scope: MusicAddScope) => void;
		onClose: () => void;
	}

	let { open, item, busyScope, onSelect, onClose }: Props = $props();

	interface Choice {
		scope: MusicAddScope;
		label: string;
		hint: string;
		disabled: boolean;
	}

	const choices = $derived.by<Choice[]>(() => {
		if (!item) return [];
		const list: Choice[] = [];
		if (item.musicItemKind === 'song') {
			list.push({
				scope: 'track',
				label: m.smartlists_add_scopeTrackLabel(),
				hint: m.smartlists_add_scopeTrackHint({ title: item.title }),
				disabled: false
			});
		}
		list.push({
			scope: 'album',
			label:
				item.primaryType === 'EP'
					? m.smartlists_add_scopeEpLabel()
					: m.smartlists_add_scopeAlbumLabel(),
			hint: m.smartlists_add_scopeAlbumHint(),
			disabled: item.musicItemKind === 'song' && !item.releaseGroupMbid
		});
		const artistKnown = Boolean(item.artistMbid || item.releaseGroupMbid || item.mbid);
		list.push({
			scope: 'artist',
			label: m.smartlists_add_scopeArtistLabel(),
			hint: artistKnown
				? m.smartlists_add_scopeArtistHint({ artist: item.artistName ?? '' })
				: m.smartlists_add_artistMissing(),
			disabled: !artistKnown
		});
		return list;
	});
</script>

<ModalWrapper {open} {onClose} maxWidth="md">
	<ModalHeader title={m.smartlists_detail_addToLibrary()} {onClose} />

	{#if item}
		<p class="mb-4 text-sm">
			<span class="font-semibold">{item.title}</span>
			{#if item.artistName}
				<span class="text-base-content/50"> · {item.artistName}</span>
			{/if}
		</p>
		<div class="space-y-1.5">
			{#each choices as choice (choice.scope)}
				<button
					type="button"
					class="flex w-full cursor-pointer items-center gap-3 rounded-xl border border-base-300 bg-base-200/45 px-4 py-3 text-left transition-colors hover:bg-base-200 disabled:cursor-not-allowed disabled:opacity-50"
					disabled={choice.disabled || busyScope !== null}
					onclick={() => onSelect(choice.scope)}
				>
					<span
						class="grid size-10 shrink-0 place-items-center rounded-full bg-base-content/10 text-base-content/80"
					>
						{#if busyScope === choice.scope}
							<Loader2 class="h-5 w-5 animate-spin" />
						{:else if choice.scope === 'track'}
							<Music2 class="h-5 w-5" />
						{:else if choice.scope === 'album'}
							<Disc3 class="h-5 w-5" />
						{:else}
							<Library class="h-5 w-5" />
						{/if}
					</span>
					<span class="min-w-0 flex-1">
						<span class="block text-sm font-semibold">{choice.label}</span>
						<span class="mt-0.5 block text-xs text-base-content/55">{choice.hint}</span>
					</span>
				</button>
			{/each}
		</div>
	{/if}
</ModalWrapper>

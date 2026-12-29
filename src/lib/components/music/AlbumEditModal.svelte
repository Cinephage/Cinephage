<script lang="ts">
	import { X } from '@lucide/svelte';
	import { ModalWrapper, ModalFooter } from '#lib/components/ui/modal/index.js';
	import * as m from '#lib/paraglide/messages.js';
	import type { AlbumEditData } from './music-card.js';
	import MusicLocationFields from './MusicLocationFields.svelte';
	import type { MusicLocation } from '#lib/types/music-location.js';
	import type { RootFolderWithSpace as RootFolder } from '#lib/types/downloadClient.js';

	interface Props {
		open: boolean;
		album: {
			title: string;
			year: number | null;
			primaryType: string | null;
			labelName: string | null;
			catalogNumber: string | null;
			barcode: string | null;
			country: string | null;
			qualityProfileId: string | null;
		};
		location: MusicLocation;
		rootFolders: RootFolder[];
		qualityProfiles: Array<{ id: string; name: string }>;
		/** What "inherit" resolves to - artist, then library, then the install default. */
		inheritedProfile: { id: string; name: string };
		saving: boolean;
		onClose: () => void;
		onSave: (data: AlbumEditData) => void;
	}

	let {
		open,
		album,
		location,
		rootFolders,
		qualityProfiles,
		inheritedProfile,
		saving,
		onClose,
		onSave
	}: Props = $props();

	let locationFields = $state<ReturnType<typeof MusicLocationFields>>();

	let title = $state('');
	let year = $state('');
	let primaryType = $state('');
	let labelName = $state('');
	let catalogNumber = $state('');
	let barcode = $state('');
	let country = $state('');
	let qualityProfileId = $state('');

	// Re-sync whenever the modal opens, so a cancelled edit never leaks back in.
	$effect(() => {
		if (!open) return;
		title = album.title;
		year = album.year ? String(album.year) : '';
		primaryType = album.primaryType ?? '';
		labelName = album.labelName ?? '';
		catalogNumber = album.catalogNumber ?? '';
		barcode = album.barcode ?? '';
		country = album.country ?? '';
		qualityProfileId = album.qualityProfileId ?? '';
	});

	const parsedYear = $derived(year.trim() ? Number.parseInt(year, 10) : null);
	const yearValid = $derived(
		parsedYear === null ||
			(Number.isInteger(parsedYear) && parsedYear >= 1900 && parsedYear <= 2100)
	);
	const canSave = $derived(title.trim().length > 0 && yearValid && !saving);

	function save() {
		if (!canSave) return;
		onSave({
			title: title.trim(),
			year: parsedYear,
			primaryType: primaryType || null,
			labelName: labelName.trim() || null,
			catalogNumber: catalogNumber.trim() || null,
			barcode: barcode.trim() || null,
			country: country.trim() || null,
			qualityProfileId: qualityProfileId || null,
			...locationFields?.getChanges()
		});
	}
</script>

<ModalWrapper {open} {onClose} maxWidth="lg" labelledBy="album-edit-modal-title">
	<!-- Header -->
	<div class="mb-4 flex items-center justify-between">
		<h3 id="album-edit-modal-title" class="text-lg font-bold">{m.music_editAlbumTitle()}</h3>
		<button class="btn btn-circle btn-ghost btn-sm" onclick={onClose} aria-label={m.action_close()}>
			<X class="h-4 w-4" />
		</button>
	</div>

	<!-- Album info -->
	<div class="mb-6 rounded-lg bg-base-200 p-3">
		<div class="font-medium">{album.title}</div>
		{#if album.year}
			<div class="text-sm text-base-content/60">{album.year}</div>
		{/if}
	</div>

	<!-- Form -->
	<div class="space-y-6">
		<section>
			<h4
				class="mb-3 border-b border-base-300 pb-1.5 text-xs font-semibold tracking-wider text-base-content/50 uppercase"
			>
				{m.library_metadata_section()}
			</h4>
			<div class="grid grid-cols-2 gap-3">
				<div class="form-control col-span-2 w-full">
					<label class="label py-0.5" for="album-title">
						<span class="label-text text-xs text-base-content/80">{m.common_title()}</span>
					</label>
					<input
						id="album-title"
						class="input-bordered input w-full input-sm"
						bind:value={title}
						disabled={saving}
					/>
				</div>

				<div class="form-control w-full">
					<label class="label py-0.5" for="album-year">
						<span class="label-text text-xs text-base-content/80">{m.common_year()}</span>
					</label>
					<input
						id="album-year"
						class="input-bordered input w-full input-sm"
						bind:value={year}
						disabled={saving}
						inputmode="numeric"
						placeholder="2009"
					/>
					{#if !yearValid}
						<span class="mt-1 text-xs text-error">{m.music_yearInvalid()}</span>
					{/if}
				</div>

				<div class="form-control w-full">
					<label class="label py-0.5" for="album-type">
						<span class="label-text text-xs text-base-content/80">{m.music_typeLabel()}</span>
					</label>
					<select
						id="album-type"
						class="select-bordered select w-full select-sm"
						bind:value={primaryType}
						disabled={saving}
					>
						<option value="">-</option>
						<option value="Album">{m.music_albumLabel()}</option>
						<option value="EP">EP</option>
						<option value="Single">{m.music_recordType_single()}</option>
						<option value="Broadcast">{m.music_typeBroadcast()}</option>
						<option value="Other">{m.library_movies_other()}</option>
					</select>
				</div>

				<div class="form-control w-full">
					<label class="label py-0.5" for="album-label">
						<span class="label-text text-xs text-base-content/80">{m.music_labelLabel()}</span>
					</label>
					<input
						id="album-label"
						class="input-bordered input w-full input-sm"
						bind:value={labelName}
						disabled={saving}
					/>
				</div>

				<div class="form-control w-full">
					<label class="label py-0.5" for="album-catalog">
						<span class="label-text text-xs text-base-content/80">{m.music_catalogNumber()}</span>
					</label>
					<input
						id="album-catalog"
						class="input-bordered input w-full input-sm"
						bind:value={catalogNumber}
						disabled={saving}
					/>
				</div>

				<div class="form-control w-full">
					<label class="label py-0.5" for="album-barcode">
						<span class="label-text text-xs text-base-content/80">{m.music_barcode()}</span>
					</label>
					<input
						id="album-barcode"
						class="input-bordered input w-full input-sm"
						bind:value={barcode}
						disabled={saving}
					/>
				</div>

				<div class="form-control w-full">
					<label class="label py-0.5" for="album-country">
						<span class="label-text text-xs text-base-content/80">{m.music_country()}</span>
					</label>
					<input
						id="album-country"
						class="input-bordered input w-full input-sm"
						bind:value={country}
						disabled={saving}
					/>
				</div>
			</div>
		</section>

		<section>
			<h4
				class="mb-3 border-b border-base-300 pb-1.5 text-xs font-semibold tracking-wider text-base-content/50 uppercase"
			>
				{m.common_qualityProfile()}
			</h4>
			<div class="form-control w-full">
				<select
					class="select-bordered select w-full select-sm"
					bind:value={qualityProfileId}
					disabled={saving}
				>
					<option value="" hidden>{inheritedProfile.name}</option>
					<option value={inheritedProfile.id}>{inheritedProfile.name}</option>
					{#each qualityProfiles.filter((profile) => profile.id !== inheritedProfile.id) as profile (profile.id)}
						<option value={profile.id}>{profile.name}</option>
					{/each}
				</select>
			</div>
		</section>

		<section>
			<h4
				class="mb-3 border-b border-base-300 pb-1.5 text-xs font-semibold tracking-wider text-base-content/50 uppercase"
			>
				{m.common_files()}
			</h4>
			<MusicLocationFields
				bind:this={locationFields}
				{open}
				idPrefix="album"
				{location}
				{rootFolders}
				disabled={saving}
			/>
		</section>
	</div>

	<ModalFooter
		onCancel={onClose}
		onSave={save}
		{saving}
		saveDisabled={!canSave}
		saveLabel={saving ? m.common_saving() : m.action_save()}
	/>
</ModalWrapper>

<script lang="ts">
	import { Pencil } from '@lucide/svelte';
	import { approveRequest, reviewApproval, type ApprovalReview } from '#lib/api/requests.js';
	import ModalWrapper from '#lib/components/ui/modal/ModalWrapper.svelte';
	import { ModalHeader, ModalFooter } from '#lib/components/ui/modal/index.js';
	import * as m from '#lib/paraglide/messages.js';
	import { effectiveResolutions } from '#lib/shared/best-file.js';
	import { toasts } from '#lib/stores/toast.svelte.js';
	import { DESIRED_QUALITIES, isAboveResolution, type DesiredQuality } from '#lib/types/library.js';

	let {
		requestId,
		disabled,
		onDone,
		compact = false
	}: { requestId: string; disabled: boolean; onDone: () => void; compact?: boolean } = $props();
	const uid = $props.id();
	let review = $state<ApprovalReview>();
	let busy = $state(false);
	let folderId = $state('');
	let selectedProfile = $state('');
	let resolution = $state<DesiredQuality | 'keep' | ''>('');
	let folder = $derived(review?.folders.find((f) => f.id === folderId));
	let defaultProfile = $derived(
		review?.profiles.find((p) => p.id === folder?.qualityProfileId) ??
			review?.profiles.find((p) => p.id === review?.defaultProfileId)
	);
	let profileId = $derived(selectedProfile || defaultProfile?.id);
	let profile = $derived(review?.profiles.find((p) => p.id === profileId));
	let choices = $derived(
		effectiveResolutions(
			DESIRED_QUALITIES.filter((q) => !isAboveResolution(q, review?.maxResolution)),
			profile?.minResolution,
			profile?.maxResolution
		)
	);
	let incompatible = $derived(
		resolution === 'keep'
			? review?.qualities.some((q) => !choices.includes(q))
			: !!resolution && !choices.includes(resolution)
	);

	async function open() {
		busy = true;
		try {
			const data = await reviewApproval(requestId);
			folderId = data.rootFolderId ?? '';
			selectedProfile = data.scoringProfileId ?? '';
			resolution = data.qualities.length > 1 ? 'keep' : (data.qualities[0] ?? '');
			review = data;
		} catch {
			toasts.error(m.requests_errorLoad());
		} finally {
			busy = false;
		}
	}
	function close() {
		if (!busy) review = undefined;
	}
	async function save() {
		if (busy || !review || !folder || !profile || incompatible) return;
		busy = true;
		try {
			const result = await approveRequest(requestId, {
				existingId: review.existingId,
				rootFolderId: folder.id,
				scoringProfileId: profile.id,
				desiredResolution: resolution || null
			});
			if (result.status === 'failed') toasts.error(m.requests_notifFailed());
			else toasts.success(m.requests_approved());
			review = undefined;
			onDone();
		} catch {
			toasts.error(m.requests_errorGeneric());
		} finally {
			busy = false;
		}
	}
</script>

<button
	type="button"
	class="btn btn-ghost {compact ? 'btn-xs' : 'btn-sm'}"
	disabled={disabled || busy}
	title={m.requests_editApprove()}
	aria-label={m.requests_editApprove()}
	onclick={open}
>
	{#if busy}
		<span class="loading loading-xs loading-spinner"></span>
	{:else}
		<Pencil class="h-4 w-4" />
	{/if}
	<span class="hidden lg:inline">{m.requests_editApprove()}</span>
</button>

{#if review}
	<ModalWrapper open onClose={close} maxWidth="md" labelledBy={uid}>
		<ModalHeader id={uid} title={m.requests_editApprove()} onClose={close} />
		<div class="space-y-4">
			<p class="font-semibold">{review.title}</p>
			{#if review.existingId}
				<p class="text-sm text-base-content/75">
					{m.requests_titleQualityHint()}
				</p>
			{/if}
			<label class="block text-sm">
				{m.common_rootFolder()}
				<select
					class="select mt-1 w-full"
					title={folder?.path}
					bind:value={folderId}
					disabled={!!review.existingId || busy}
				>
					{#if !review.folders.length}
						<option value="">
							{m.library_add_noRootFoldersConfigured()}
						</option>
					{/if}
					{#each review.folders as f (f.id)}
						<option value={f.id} title={f.path}>
							{f.name}{review.folders.some((other) => other.id !== f.id && other.name === f.name)
								? ' · ' + f.path
								: ''}
						</option>
					{/each}
				</select>
			</label>
			<label class="block text-sm">
				{m.common_qualityProfile()}
				<select class="select mt-1 w-full" bind:value={selectedProfile} disabled={busy}>
					<option value="">
						{m.requests_profileDefault()} · {defaultProfile?.name}
					</option>
					{#each review.profiles as p (p.id)}
						<option
							value={p.id}
							disabled={isAboveResolution(p.minResolution, review.maxResolution)}
						>
							{p.name}
						</option>
					{/each}
				</select>
			</label>
			<label class="block text-sm">
				{m.library_resolution()}
				<select
					class="select mt-1 w-full"
					aria-describedby={uid + '-resolution-hint'}
					bind:value={resolution}
					disabled={busy}
				>
					{#if review.qualities.length > 1}
						<option value="keep">
							{review.qualities.join(', ')}
						</option>
					{/if}
					<option value="">{m.library_resolutionAny()}</option>
					{#each DESIRED_QUALITIES as q (q)}
						<option value={q} disabled={!choices.includes(q)}>
							{q}
						</option>
					{/each}
				</select>
			</label>
			<p id={uid + '-resolution-hint'} class="-mt-2.5 text-xs text-base-content/70">
				{m.requests_approvalResolutionHint()}
			</p>
			{#if review.maxResolution}
				<p class="text-sm">
					{m.requests_maxResolution({ resolution: review.maxResolution })}
				</p>
			{/if}
			{#if incompatible}
				<p role="alert" class="text-sm text-error">
					{m.requests_errorResolutionInvalid()}
				</p>
			{/if}
		</div>
		<ModalFooter
			saving={busy}
			saveDisabled={!folder ||
				!profile ||
				incompatible ||
				isAboveResolution(profile.minResolution, review.maxResolution)}
			saveLabel={m.requests_approve()}
			onSave={save}
			onCancel={close}
		/>
	</ModalWrapper>
{/if}

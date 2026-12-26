<script lang="ts">
	import { updateInstallCount } from '#lib/api/settings.js';
	import * as m from '#lib/paraglide/messages.js';
	import type { InstallCountPayload } from '#lib/shared/install-count.js';
	import { toasts } from '#lib/stores/toast.svelte.js';
	import InstallCountPayloadView from './InstallCountPayload.svelte';

	let { payload }: { payload: InstallCountPayload } = $props();

	let answered = $state(false);
	let saving = $state(false);

	async function answer(enabled: boolean) {
		saving = true;
		try {
			await updateInstallCount(enabled);
			answered = true;
			toasts.success(enabled ? m.installCount_enabled() : m.installCount_disabled());
		} catch (cause) {
			toasts.error(m.installCount_saveFailed(), {
				description: cause instanceof Error ? cause.message : undefined
			});
		} finally {
			saving = false;
		}
	}
</script>

{#if !answered}
	<section class="card border border-base-300 bg-base-200">
		<div class="card-body gap-3 p-4">
			<h2 class="font-semibold">{m.installCount_question()}</h2>
			<p class="text-sm text-base-content/70">{m.installCount_description()}</p>
			<InstallCountPayloadView {payload} />
			<!-- Both answers look the same: neither is the expected one. -->
			<div class="flex flex-wrap items-center gap-2">
				<button type="button" class="btn btn-sm" disabled={saving} onclick={() => answer(true)}>
					{m.installCount_yes()}
				</button>
				<button type="button" class="btn btn-sm" disabled={saving} onclick={() => answer(false)}>
					{m.installCount_no()}
				</button>
				<span class="text-xs text-base-content/60">{m.installCount_changeLater()}</span>
			</div>
		</div>
	</section>
{/if}

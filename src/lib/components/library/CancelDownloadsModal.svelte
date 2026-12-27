<script lang="ts">
	import ConfirmationModal from '#lib/components/ui/modal/ConfirmationModal.svelte';
	import { removeQueueItem } from '#lib/api/downloads.js';
	import { toasts } from '#lib/stores/toast.svelte.js';
	import * as m from '#lib/paraglide/messages.js';

	interface Props {
		/** The downloads to ask about; nothing is shown without any. */
		downloads: { id: string; title: string }[];
		onCancelled: (id: string) => void;
		onClose: () => void;
	}

	let { downloads, onCancelled, onClose }: Props = $props();

	let cancelling = $state(false);

	async function cancelDownloads() {
		cancelling = true;
		try {
			let firstError: unknown;
			for (const { id } of $state.snapshot(downloads)) {
				try {
					await removeQueueItem(id, { deleteFiles: true });
					onCancelled(id);
				} catch (error) {
					firstError ??= error;
				}
			}
			if (firstError) {
				toasts.error(m.library_cancelDownloads_failed(), {
					description: firstError instanceof Error ? firstError.message : undefined
				});
			}
		} finally {
			cancelling = false;
			onClose();
		}
	}
</script>

<ConfirmationModal
	open={downloads.length > 0}
	title={m.library_cancelDownloads_title()}
	message={m.library_cancelDownloads_message()}
	confirmLabel={m.library_cancelDownloads_confirm()}
	cancelLabel={m.library_cancelDownloads_keep()}
	confirmVariant="error"
	loading={cancelling}
	onConfirm={cancelDownloads}
	onCancel={onClose}
>
	<ul class="max-h-48 list-disc space-y-1 overflow-y-auto pl-5 text-sm">
		{#each downloads as download (download.id)}
			<li class="break-all">{download.title}</li>
		{/each}
	</ul>
</ConfirmationModal>

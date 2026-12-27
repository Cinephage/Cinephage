import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/svelte';
import * as m from '#lib/paraglide/messages.js';

const { removeQueueItem, toastError } = vi.hoisted(() => ({
	removeQueueItem: vi.fn(),
	toastError: vi.fn()
}));
vi.mock('#lib/api/downloads.js', () => ({ removeQueueItem }));
vi.mock('#lib/stores/toast.svelte.js', () => ({ toasts: { error: toastError } }));

import CancelDownloadsModal from './CancelDownloadsModal.svelte';

const downloads = [
	{ id: 'one', title: 'Show.S01' },
	{ id: 'two', title: 'Show.S02' }
];

function open() {
	const props = { downloads, onCancelled: vi.fn(), onClose: vi.fn() };
	render(CancelDownloadsModal, { props });
	return props;
}

describe('CancelDownloadsModal', () => {
	afterEach(cleanup);
	beforeEach(() => {
		removeQueueItem.mockReset().mockResolvedValue({});
		toastError.mockReset();
	});

	it('names the downloads and leaves them alone when they are kept', () => {
		const { onClose } = open();
		expect(screen.getByText('Show.S01')).toBeTruthy();
		screen.getByText(m.library_cancelDownloads_keep()).click();
		expect(onClose).toHaveBeenCalled();
		expect(removeQueueItem).not.toHaveBeenCalled();
	});

	it('goes on after a download that cannot be cancelled', async () => {
		removeQueueItem.mockRejectedValueOnce(new Error('client is offline'));
		const { onCancelled, onClose } = open();
		screen.getByText(m.library_cancelDownloads_confirm()).click();
		await waitFor(() => expect(onClose).toHaveBeenCalled());
		expect(removeQueueItem).toHaveBeenCalledWith('one', { deleteFiles: true });
		expect(onCancelled.mock.calls).toEqual([['two']]);
		expect(toastError).toHaveBeenCalledOnce();
	});
});

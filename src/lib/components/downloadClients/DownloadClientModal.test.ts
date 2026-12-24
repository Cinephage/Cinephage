// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import DownloadClientModal from './DownloadClientModal.svelte';
import type { UnifiedClientItem } from '#lib/types/downloadClient.js';

const deadTorrentSettings = {
	deadTorrentEnabled: true,
	deadTorrentGraceMinutes: 60,
	deadTorrentMetadataMinutes: 60,
	deadTorrentNoProgressMinutes: 360,
	deadTorrentStrikes: 3,
	deadTorrentPrivateAction: 'warn' as const
};

function renderEdit(categoryMap: Record<string, string> | null) {
	const onSave = vi.fn();
	// The shape the settings page hands to the dialog
	const client: UnifiedClientItem = {
		id: 'client-1',
		name: 'qBit',
		type: 'download-client',
		implementation: 'qbittorrent',
		host: 'localhost',
		port: 8080,
		useSsl: false,
		enabled: true,
		movieCategory: 'movies',
		tvCategory: 'tv',
		categoryMap
	};
	render(DownloadClientModal, {
		props: {
			open: true,
			mode: 'edit',
			client,
			saving: false,
			onClose: vi.fn(),
			onSave,
			onTest: vi.fn().mockResolvedValue({ success: true }),
			stalledTimeoutMinutes: 0,
			stalledProgressTimeoutMinutes: 0,
			stalledProgressThreshold: 0,
			stalledBlocklistHours: 72,
			deadTorrentSettings,
			onSaveDeadTorrentSettings: vi.fn(),
			onSaveStalledBehavior: vi.fn()
		}
	});
	return onSave;
}

afterEach(() => cleanup());

describe('DownloadClientModal music category', () => {
	it.each([
		['tunes', { movie: 'movies', tv: 'tv', music: 'tunes' }, 'tunes'],
		['', { movie: 'movies', tv: 'tv' }, null],
		['', null, null]
	])('shows %j and saves it back unchanged', async (shown, categoryMap, saved) => {
		const onSave = renderEdit(categoryMap);

		expect(screen.getByLabelText<HTMLInputElement>('Music').value).toBe(shown);
		await fireEvent.click(screen.getByRole('button', { name: 'Save' }));

		await waitFor(() => expect(onSave).toHaveBeenCalled());
		expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ musicCategory: saved }), false);
	});
});

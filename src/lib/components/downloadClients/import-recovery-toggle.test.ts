import { flushSync, mount, tick, unmount } from 'svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';
import ClientSpecificOptions from './ClientSpecificOptions.svelte';

let mounted: ReturnType<typeof mount> | null = null;

afterEach(async () => {
	if (mounted) await unmount(mounted);
	mounted = null;
	document.body.innerHTML = '';
});

function renderToggle(enabled: boolean, onSave: (enabled: boolean) => Promise<void>) {
	mounted = mount(ClientSpecificOptions, {
		target: document.body,
		props: {
			maxConnections: 1,
			priority: 1,
			movieCategory: 'movies',
			tvCategory: 'tv',
			musicCategory: 'music',
			recentPriority: 'normal',
			olderPriority: 'normal',
			initialState: 'start',
			sequentialDownload: false,
			removeAfterImport: false,
			seedRatioLimit: '',
			seedTimeLimit: '',
			downloadPathLocal: '',
			downloadPathRemote: '',
			tempPathLocal: '',
			tempPathRemote: '',
			stalledTimeout: 0,
			stalledProgressTimeout: 0,
			stalledThreshold: 0,
			stalledBlocklist: 0,
			saveStalledBehaviorSuccess: false,
			deadTorrent: {
				deadTorrentEnabled: false,
				deadTorrentGraceMinutes: 60,
				deadTorrentMetadataMinutes: 60,
				deadTorrentNoProgressMinutes: 360,
				deadTorrentStrikes: 3,
				deadTorrentPrivateAction: 'warn'
			},
			saveDeadTorrentSuccess: false,
			importRecoveryEnabled: enabled,
			onSaveImportRecovery: onSave,
			isNntpServer: false,
			selectedDefinition: null,
			usesApiKey: false,
			isMountModeClient: false,
			onBrowse: () => {}
		}
	});
	flushSync();
	const toggle = document.querySelector<HTMLInputElement>(
		'input[aria-label="Replace bad downloads automatically"]'
	);
	if (!toggle) throw new Error('toggle not rendered');
	return toggle;
}

describe('the switch that replaces bad downloads', () => {
	it('shows the stored value and saves a change', async () => {
		const onSave = vi.fn().mockResolvedValue(undefined);
		const toggle = renderToggle(false, onSave);
		expect(toggle.checked).toBe(false);

		toggle.click();
		await tick();

		expect(onSave).toHaveBeenCalledExactlyOnceWith(true);
	});

	it('goes back when the change could not be saved', async () => {
		const toggle = renderToggle(false, vi.fn().mockRejectedValue(new Error('offline')));

		toggle.click();
		expect(toggle.checked).toBe(true);

		await vi.waitFor(() => expect(toggle.checked).toBe(false));
		expect(toggle.disabled).toBe(false);
	});
});

import { flushSync, mount, tick, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { updateMonitoringSettings } from '#lib/api/index.js';
import DownloadHandlingSettings from '#lib/components/settings/DownloadHandlingSettings.svelte';

vi.mock('#lib/api/index.js', () => ({
	updateMonitoringSettings: vi.fn()
}));

const updateMonitoringSettingsMock = vi.mocked(updateMonitoringSettings);

let mounted: ReturnType<typeof mount> | null = null;

beforeEach(() => {
	updateMonitoringSettingsMock.mockReset();
	updateMonitoringSettingsMock.mockResolvedValue({} as never);
});

afterEach(async () => {
	if (mounted) await unmount(mounted);
	mounted = null;
	document.body.innerHTML = '';
});

function renderToggle(enabled: boolean) {
	mounted = mount(DownloadHandlingSettings, {
		target: document.body,
		props: {
			stalledTimeoutMinutes: 0,
			stalledProgressTimeoutMinutes: 0,
			stalledProgressThreshold: 0,
			stalledBlocklistHours: 0,
			deadTorrentSettings: {
				deadTorrentEnabled: false,
				deadTorrentGraceMinutes: 60,
				deadTorrentMetadataMinutes: 60,
				deadTorrentNoProgressMinutes: 360,
				deadTorrentStrikes: 3,
				deadTorrentPrivateAction: 'warn'
			},
			importRecoveryEnabled: enabled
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
		const toggle = renderToggle(false);
		expect(toggle.checked).toBe(false);

		toggle.click();
		await tick();

		expect(updateMonitoringSettingsMock).toHaveBeenCalledExactlyOnceWith({
			importRecoveryEnabled: true
		});
	});

	it('goes back when the change could not be saved', async () => {
		updateMonitoringSettingsMock.mockRejectedValueOnce(new Error('offline'));
		const toggle = renderToggle(false);

		toggle.click();
		expect(toggle.checked).toBe(true);

		await vi.waitFor(() => expect(toggle.checked).toBe(false));
		expect(toggle.disabled).toBe(false);
	});
});

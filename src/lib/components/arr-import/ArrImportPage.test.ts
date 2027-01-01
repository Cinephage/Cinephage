// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import ArrImportPage from './ArrImportSettings.svelte';
import type { ArrImportPreview, ArrImportReport, ArrImportStatus } from '#lib/shared/arr-import.js';

const api = vi.hoisted(() => ({
	getArrImportStatus: vi.fn(),
	previewArrImport: vi.fn(),
	startArrImport: vi.fn()
}));
vi.mock('#lib/api/arr-import.js', () => api);
vi.mock('$app/paths', () => ({ resolve: (path: string) => path }));
vi.mock('$app/state', () => ({
	page: { data: {}, url: new URL('http://localhost/settings/system/arr-import') }
}));

const status = (overrides: Partial<ArrImportStatus> = {}): ArrImportStatus => ({
	running: false,
	app: null,
	done: 0,
	total: 0,
	report: null,
	error: null,
	...overrides
});
const preview: ArrImportPreview = {
	app: 'radarr',
	version: '6',
	folders: [
		{ path: '/movies', titles: 3, exists: false },
		{ path: '/here', titles: 1, exists: true }
	],
	clients: [
		{
			id: 1,
			name: 'qBit',
			implementation: 'QBittorrent',
			address: 'qbit:8080',
			status: 'new',
			needsSecret: true
		},
		{
			id: 2,
			name: 'Hole',
			implementation: 'TorrentBlackhole',
			address: '',
			status: 'unsupported',
			needsSecret: false
		}
	],
	profiles: [
		{
			id: 4,
			name: 'HD-1080p',
			titles: 4,
			exists: false,
			formats: 2,
			skippedFormats: [{ name: 'Freeleech', issue: 'condition' }]
		},
		{ id: 5, name: 'Unused', titles: 0, exists: false, formats: 0, skippedFormats: [] }
	],
	renames: false,
	naming: [
		{
			key: 'movieFileFormat',
			source: '{Movie Title}{[Custom Formats]}',
			target: '{Title}',
			status: 'new',
			dropped: ['Custom Formats'],
			changed: [],
			example: 'The Example.mkv'
		},
		{
			key: 'colonReplacement',
			source: '~',
			target: null,
			status: 'unsupported',
			dropped: [],
			changed: [],
			example: null
		}
	],
	delays: [
		{
			id: 1,
			name: 'Radarr',
			usenetDelay: 60,
			torrentDelay: 120,
			titles: 4,
			exists: false,
			issues: ['score']
		}
	],
	blocklist: { total: 12, known: 2 },
	titles: { total: 4, existing: 1 }
};
/** What an import did, as far as a test does not say otherwise. */
const nothingDone: ArrImportReport = {
	formats: 0,
	profiles: 0,
	clients: 0,
	folders: 0,
	titles: 0,
	existingTitles: 0,
	naming: 0,
	delays: 0,
	blocked: 0,
	skippedBlocks: 0,
	problems: []
};

async function look() {
	render(ArrImportPage);
	await fireEvent.input(screen.getByLabelText(/^address/i), {
		target: { value: 'http://radarr:7878 ' }
	});
	await fireEvent.input(screen.getByLabelText(/api key/i), { target: { value: 'key' } });
	await fireEvent.click(screen.getByRole('button', { name: /see what can be imported/i }));
}

describe('Radarr and Sonarr import page', () => {
	beforeEach(() => {
		vi.resetAllMocks();
		api.getArrImportStatus.mockResolvedValue(status());
		api.previewArrImport.mockResolvedValue(preview);
	});
	afterEach(() => cleanup());

	it('imports what is picked, with the paths and passwords typed in', async () => {
		api.startArrImport.mockResolvedValue(status({ running: true, app: 'radarr', total: 3 }));
		await look();
		await fireEvent.input(await screen.findByLabelText('Path in Cinephage'), {
			target: { value: '/data/movies' }
		});
		// Radarr may still be downloading with it.
		expect(screen.queryByLabelText('Password or API key')).toBeNull();
		await fireEvent.click(screen.getByRole('checkbox', { name: /qBit/ }));
		await fireEvent.input(screen.getByLabelText('Password or API key'), {
			target: { value: 'secret' }
		});
		expect(screen.getByText(/Freeleech: a kind of condition/)).toBeTruthy();
		expect(screen.getByText(/TorrentBlackhole is not supported/)).toBeTruthy();

		await fireEvent.click(screen.getByRole('button', { name: 'Import' }));

		// The profile that no title uses is not picked by itself.
		expect(api.startArrImport).toHaveBeenCalledWith({
			url: 'http://radarr:7878',
			apiKey: 'key',
			folders: [{ path: '/movies', target: '/data/movies' }],
			clients: [{ id: 1, secret: 'secret' }],
			profiles: [4],
			naming: [],
			delays: [],
			blocklist: false,
			titles: true
		});
		expect(await screen.findByText('0 of 3 titles')).toBeTruthy();
	});

	it('says what of the naming, the delays and the blocklist does not come along', async () => {
		api.startArrImport.mockResolvedValue(
			status({
				app: 'radarr',
				report: { ...nothingDone, naming: 1, delays: 1, blocked: 2, skippedBlocks: 10 }
			})
		);
		await look();

		expect(await screen.findByText('Radarr does not rename files at the moment.')).toBeTruthy();
		expect(screen.getByText('Left out, without an equivalent: Custom Formats')).toBeTruthy();
		expect(screen.getByText('Cinephage has no equivalent for ~.')).toBeTruthy();
		expect(screen.getByText(/for its custom format score/)).toBeTruthy();
		await fireEvent.click(screen.getByRole('checkbox', { name: /Movie File Format/ }));
		await fireEvent.click(screen.getByRole('checkbox', { name: /^Radarr/ }));
		await fireEvent.click(screen.getByRole('checkbox', { name: /Block 12 releases/ }));
		await fireEvent.click(screen.getByRole('button', { name: 'Import' }));

		expect(api.startArrImport).toHaveBeenCalledWith(
			expect.objectContaining({ naming: ['movieFileFormat'], delays: [1], blocklist: true })
		);
		expect(await screen.findByText(/10 blocked releases were left out/)).toBeTruthy();
		expect(screen.getByText(/1 delay profiles, 2 blocked releases/)).toBeTruthy();
	});

	it('says why the app does not answer', async () => {
		api.previewArrImport.mockRejectedValue(new Error('Wrong API key'));
		await look();

		expect((await screen.findByRole('alert')).textContent).toContain('Wrong API key');
	});

	it('follows an import that runs, up to its report', async () => {
		api.getArrImportStatus
			.mockResolvedValueOnce(status({ running: true, app: 'sonarr', done: 1, total: 2 }))
			.mockResolvedValue(
				status({
					app: 'sonarr',
					done: 2,
					total: 2,
					report: {
						...nothingDone,
						titles: 1,
						problems: [{ name: 'Lost Show', reason: 'TMDB does not know this show' }]
					}
				})
			);
		render(ArrImportPage);

		expect(await screen.findByText('1 of 2 titles')).toBeTruthy();
		await waitFor(() => expect(screen.getByText(/Lost Show/)).toBeTruthy(), { timeout: 4000 });
		expect(screen.queryByText('1 of 2 titles')).toBeNull();
	});

	it('says how many episodes the app does not have', async () => {
		api.getArrImportStatus.mockResolvedValue(
			status({ app: 'sonarr', report: { ...nothingDone, titles: 1, unknownEpisodes: 3 } })
		);
		render(ArrImportPage);

		expect(
			await screen.findByText(
				/3 episodes are not monitored because Sonarr has none with their numbers/
			)
		).toBeTruthy();
	});
});

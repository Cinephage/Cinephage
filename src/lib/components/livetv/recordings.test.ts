// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import RecordingsPage from '../../../routes/livetv/recordings/+page.svelte';
import RecordProgram from './RecordProgram.svelte';
import { recordings } from '#lib/stores/recordings.svelte.js';
import type { Recording, RecordingOverview } from '#lib/shared/recordings.js';
import type { EpgProgram } from '#lib/types/livetv.js';

const api = vi.hoisted(() => ({
	getRecordings: vi.fn(),
	scheduleRecording: vi.fn(),
	stopRecording: vi.fn(),
	removeRecording: vi.fn(),
	removeRecordingRule: vi.fn(),
	saveRecordingSettings: vi.fn(),
	recordingFileUrl: (id: string) => `/file/${id}`
}));
vi.mock('#lib/api/recordings.js', () => api);

const startTime = new Date(Date.now() + 3_600_000).toISOString();
const endTime = new Date(Date.now() + 7_200_000).toISOString();

const recording = (values: Partial<Recording>): Recording => ({
	id: 'r1',
	lineupItemId: 'item',
	ruleId: null,
	channelName: 'One',
	title: 'Film',
	episode: null,
	episodeTitle: null,
	description: null,
	startTime,
	endTime,
	status: 'scheduled',
	fileName: null,
	size: 0,
	cuts: 0,
	error: null,
	conflict: false,
	...values
});
const overview = (values: Partial<RecordingOverview> = {}): RecordingOverview => ({
	recordings: [],
	rules: [],
	settings: { folder: '/recordings', startEarly: 2, endLate: 10 },
	...values
});

beforeEach(() => {
	vi.clearAllMocks();
	recordings.overview = null;
	HTMLDialogElement.prototype.showModal ??= vi.fn();
	HTMLDialogElement.prototype.close ??= vi.fn();
});
afterEach(cleanup);

describe('RecordProgram', () => {
	const program = { id: 'p1', title: 'Film', startTime, endTime } as EpgProgram;
	const button = (name: string) => screen.getByRole('button', { name });

	it('records once or every time, then offers to cancel', async () => {
		recordings.overview = overview();
		api.getRecordings.mockResolvedValue(overview({ recordings: [recording({})] }));
		render(RecordProgram, { lineupItemId: 'item', program });

		await fireEvent.click(button('Record every airing'));
		expect(api.scheduleRecording).toHaveBeenCalledWith({
			lineupItemId: 'item',
			programId: 'p1',
			everyAiring: true
		});
		await fireEvent.click(await screen.findByRole('button', { name: 'Cancel recording' }));
		expect(api.removeRecording).toHaveBeenCalledWith('r1');
	});

	it('asks for a folder first, and offers nothing for what is over', () => {
		recordings.overview = overview({ settings: { folder: '', startEarly: 2, endLate: 10 } });
		render(RecordProgram, { lineupItemId: 'item', program });
		expect(screen.queryByRole('button')).toBeNull();
		expect(screen.getByRole('link').getAttribute('href')).toContain('/livetv/recordings');
		cleanup();

		recordings.overview = overview();
		render(RecordProgram, { lineupItemId: 'item', program: { ...program, endTime: startTime } });
		expect(screen.getAllByRole('button').length).toBe(2);
		cleanup();
		render(RecordProgram, {
			lineupItemId: 'item',
			program: { ...program, endTime: '2020-01-01T00:00:00.000Z' }
		});
		expect(screen.queryByRole('button')).toBeNull();
	});
});

describe('the recordings page', () => {
	it('tells what went wrong, and only asks before a file is deleted', async () => {
		api.getRecordings.mockResolvedValue(
			overview({
				recordings: [
					recording({ id: 'done', status: 'completed', fileName: 'Film.ts', size: 2048, cuts: 2 }),
					recording({ id: 'lost', title: 'Match', status: 'failed', error: 'missed' }),
					recording({ id: 'odd', title: 'News', status: 'failed', error: 'Upstream error: 403' }),
					recording({ id: 'soon', title: 'Show', conflict: true, error: 'busy' })
				]
			})
		);
		render(RecordingsPage);

		expect(await screen.findByText('Cinephage was not running')).toBeTruthy();
		expect(screen.getByText('Upstream error: 403')).toBeTruthy();
		expect(screen.getByText('Waiting for a free stream')).toBeTruthy();
		expect(screen.getByText('Too many at once')).toBeTruthy();
		expect(screen.getByText('Stream lost 2×')).toBeTruthy();
		expect(screen.getByRole('link', { name: 'Download' }).getAttribute('href')).toBe('/file/done');

		// Newest first: News, Match, Film.
		const [odd, , done] = screen.getAllByRole('button', { name: 'Delete' });
		await fireEvent.click(odd);
		expect(api.removeRecording).toHaveBeenCalledWith('odd');
		api.removeRecording.mockClear();
		await fireEvent.click(done);
		expect(api.removeRecording).not.toHaveBeenCalled();
		expect(screen.getByText('Film and its file will be deleted.')).toBeTruthy();
	});

	it('stops a running recording', async () => {
		api.getRecordings.mockResolvedValue(
			overview({ recordings: [recording({ status: 'recording' })] })
		);
		render(RecordingsPage);
		await fireEvent.click(await screen.findByRole('button', { name: 'Stop and keep' }));
		await waitFor(() => expect(api.stopRecording).toHaveBeenCalledWith('r1'));
	});
});

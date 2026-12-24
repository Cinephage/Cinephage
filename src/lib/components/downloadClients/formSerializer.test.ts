import { describe, expect, it } from 'vitest';
import { serializeDownloadClientForm, type DownloadClientFormState } from './formSerializer';

function formState(musicCategory: string): DownloadClientFormState {
	return {
		name: 'qBit',
		enabled: true,
		host: 'localhost',
		port: 8080,
		useSsl: false,
		urlBase: '',
		urlBaseEnabled: false,
		mountMode: '',
		username: '',
		password: '',
		movieCategory: 'movies',
		tvCategory: 'tv',
		musicCategory,
		recentPriority: 'normal',
		olderPriority: 'normal',
		initialState: 'start',
		sequentialDownload: false,
		downloadPathLocal: '',
		downloadPathRemote: '',
		tempPathLocal: '',
		tempPathRemote: '',
		maxConnections: 10,
		priority: 1,
		implementation: 'qbittorrent',
		allowMovies: true,
		allowTv: true
	};
}

describe('download client form music category', () => {
	it.each(['add', 'edit'] as const)('sends the typed category on %s', (mode) => {
		expect(serializeDownloadClientForm(formState(' tunes '), false, mode)).toMatchObject({
			musicCategory: 'tunes'
		});
	});

	it('sends nothing for a blank field on add', () => {
		expect(serializeDownloadClientForm(formState('  '), false, 'add')).not.toHaveProperty(
			'musicCategory'
		);
	});

	it('sends null for a blank field on edit, to clear the stored category', () => {
		expect(serializeDownloadClientForm(formState(''), false, 'edit')).toMatchObject({
			musicCategory: null
		});
	});
});

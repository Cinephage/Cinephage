import { describe, expect, it } from 'vitest';
import {
	linkServerTracks,
	type LibraryTrackRef,
	type ServerAudioRef
} from './server-track-link.js';

function server(overrides: Partial<ServerAudioRef> = {}): ServerAudioRef {
	return {
		serverItemId: 'srv-1',
		title: 'One More Time',
		artistName: 'Daft Punk',
		albumName: 'Discovery',
		duration: 320,
		...overrides
	};
}

function library(overrides: Partial<LibraryTrackRef> = {}): LibraryTrackRef {
	return {
		id: 'track-1',
		title: 'One More Time',
		albumTitle: 'Discovery',
		artistName: 'Daft Punk',
		duration: 320,
		...overrides
	};
}

describe('linkServerTracks', () => {
	it('links on artist + album + title', () => {
		const links = linkServerTracks([server()], [library()]);
		expect(links).toEqual([{ serverItemId: 'srv-1', trackId: 'track-1', matchedBy: 'album' }]);
	});

	it('treats an edition tag in the title as the same work', () => {
		const links = linkServerTracks(
			[server({ title: 'One More Time (Remastered 2015)' })],
			[library()]
		);
		expect(links[0]?.trackId).toBe('track-1');
	});

	it('ignores a bracketed suffix on the album name', () => {
		const links = linkServerTracks(
			[server({ albumName: 'Discovery (Deluxe Edition)' })],
			[library()]
		);
		expect(links[0]?.matchedBy).toBe('album');
	});

	it('falls back to the title when the server names the album differently', () => {
		const links = linkServerTracks(
			[server({ albumName: 'Now That Is What I Call Music 74' })],
			[library()]
		);
		expect(links).toEqual([{ serverItemId: 'srv-1', trackId: 'track-1', matchedBy: 'title' }]);
	});

	it('breaks a duplicate title by duration', () => {
		const tracks = [
			library({ id: 'short', duration: 180 }),
			library({ id: 'long', duration: 420 })
		];
		const links = linkServerTracks([server({ duration: 421 })], tracks);
		expect(links[0]?.trackId).toBe('long');
	});

	it('refuses to guess between two tracks it cannot tell apart', () => {
		const tracks = [library({ id: 'a' }), library({ id: 'b' })];
		expect(linkServerTracks([server()], tracks)).toEqual([]);
	});

	it('refuses a duration that is not the same recording', () => {
		const links = linkServerTracks([server({ duration: 210 })], [library({ duration: 320 })]);
		expect(links).toEqual([]);
	});

	it('still links a streamed shortcut with no duration', () => {
		const links = linkServerTracks([server({ duration: null })], [library({ duration: 320 })]);
		expect(links[0]?.trackId).toBe('track-1');
	});

	it('does not link a cover of the same title by another artist', () => {
		const links = linkServerTracks(
			[server({ artistName: 'Some Cover Band', albumName: 'Tribute Album' })],
			[library()]
		);
		expect(links).toEqual([]);
	});

	it('keeps two artists apart when they share a title', () => {
		const tracks = [
			library({ id: 'daft', artistName: 'Daft Punk' }),
			library({ id: 'tribute', artistName: 'The Punk Dafts', albumTitle: 'Covers' })
		];
		const links = linkServerTracks([server()], tracks);
		expect(links[0]?.trackId).toBe('daft');
	});

	it('links every item of a multi-artist server sweep independently', () => {
		const tracks = [
			library({ id: 't1', title: 'One More Time' }),
			library({ id: 't2', title: 'Aerodynamic', duration: 212 }),
			library({ id: 't3', title: 'Digital Love', duration: 301 })
		];
		const refs = [
			server({ serverItemId: 's1' }),
			server({ serverItemId: 's2', title: 'Aerodynamic', duration: 212 }),
			server({ serverItemId: 's3', title: 'Digital Love', duration: 301 }),
			server({ serverItemId: 's4', title: 'Not In The Library' })
		];
		const links = linkServerTracks(refs, tracks);
		expect(links.map((link) => link.trackId)).toEqual(['t1', 't2', 't3']);
	});
});

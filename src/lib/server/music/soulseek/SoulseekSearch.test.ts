import { describe, expect, it } from 'vitest';
import {
	candidateTitle,
	groupResponses,
	matchAlbumFiles,
	rankTrackFiles,
	soulseekGuid,
	trackNameFromFile
} from './SoulseekSearch';
import type { SlskdSearchResponse } from '#lib/server/downloadClients/slskd/api.js';

function response(
	username: string,
	files: string[],
	overrides: Partial<SlskdSearchResponse> = {}
): SlskdSearchResponse {
	return {
		username,
		hasFreeUploadSlot: true,
		queueLength: 0,
		uploadSpeed: 1_000_000,
		files: files.map((filename, index) => ({
			filename,
			size: 10_000 + index,
			bitRate: 320,
			length: 200,
			extension: filename.split('.').pop() ?? ''
		})),
		...overrides
	};
}

describe('trackNameFromFile', () => {
	it('strips the track number and extension a peer name carries', () => {
		expect(trackNameFromFile('Music\\Album\\01 - Best In The Burbs.flac')).toBe(
			'Best In The Burbs'
		);
		expect(trackNameFromFile('02. Buddaflie.mp3')).toBe('Buddaflie');
		expect(trackNameFromFile('1 - Ransom (ft. Knowledge).mp3')).toBe('Ransom');
	});
});

describe('groupResponses', () => {
	it('groups one peer folder as one candidate and ignores non-audio files', () => {
		const groups = groupResponses([
			response('alice', [
				'Music\\Album\\01 - One.flac',
				'Music\\Album\\02 - Two.flac',
				'Music\\Album\\cover.jpg',
				'Music\\Album\\info.nfo'
			]),
			response('bob', ['Other\\Album\\01 - One.mp3'])
		]);

		expect(groups).toHaveLength(2);
		const alice = groups.find((group) => group.username === 'alice');
		expect(alice?.files).toHaveLength(2);
		expect(alice?.directory).toBe('Music/Album');
	});

	it('keeps two folders from the same peer apart', () => {
		const groups = groupResponses([
			response('alice', ['A\\Album\\01 - One.flac', 'B\\Album\\01 - One.flac'])
		]);
		expect(groups).toHaveLength(2);
	});
});

describe('matchAlbumFiles', () => {
	const tracks = [
		{ title: 'One', discNumber: 1, trackNumber: 1, duration: 200 },
		{ title: 'Two', discNumber: 1, trackNumber: 2, duration: 200 }
	];

	it('matches files in any order and reports every track found', () => {
		const [group] = groupResponses([
			response('alice', ['A\\Album\\02 - Two.flac', 'A\\Album\\01 - One.flac'])
		]);
		const match = matchAlbumFiles(group, tracks);
		expect(match.matched).toBe(2);
		expect(match.files.map((file) => trackNameFromFile(file!.filename))).toEqual(['One', 'Two']);
	});

	it('leaves a track unmatched when the peer does not have it', () => {
		const [group] = groupResponses([response('alice', ['A\\Album\\01 - One.flac'])]);
		const match = matchAlbumFiles(group, tracks);
		expect(match.matched).toBe(1);
	});

	it('does not trust a name match whose duration is a different recording', () => {
		const [group] = groupResponses([
			response('alice', ['A\\Album\\01 - One.flac'], {
				files: [{ filename: 'A\\Album\\01 - One.flac', size: 1000, length: 900 }]
			})
		]);
		// 900 s against a 200 s track is a different take on the name alone, and
		// one weak signal is not enough to call the album present.
		expect(matchAlbumFiles(group, tracks).matched).toBe(0);
	});
});

describe('candidateTitle', () => {
	it('names a lossless folder as its codec so the quality ladder can read it', () => {
		const title = candidateTitle('Chris Webby', 'Optimus Rhyme', [
			{ filename: 'A\\01 - One.flac', size: 1 },
			{ filename: 'A\\02 - Two.flac', size: 1 }
		]);
		expect(title).toBe('Chris Webby - Optimus Rhyme [FLAC]');
	});

	it('carries the average stated bitrate for a lossy folder', () => {
		const title = candidateTitle('Chris Webby', 'Optimus Rhyme', [
			{ filename: 'A\\01 - One.mp3', size: 1, bitRate: 320 },
			{ filename: 'A\\02 - Two.mp3', size: 1, bitRate: 128 }
		]);
		expect(title).toBe('Chris Webby - Optimus Rhyme [MP3 224kbps]');
	});
});

describe('soulseekGuid', () => {
	it('is stable for one peer folder and different for another', () => {
		expect(soulseekGuid('alice', 'Music/Album')).toBe(soulseekGuid('alice', 'Music/Album'));
		expect(soulseekGuid('alice', 'Music/Album')).not.toBe(soulseekGuid('bob', 'Music/Album'));
		expect(soulseekGuid('alice', 'Music/Album')).toMatch(/^slskd-[0-9a-f]{16}$/);
	});
});

describe('rankTrackFiles', () => {
	const song = { title: 'Shoot Em Up', duration: 200 };

	it('offers the same song from every peer that has it, without needing the album', () => {
		const ranked = rankTrackFiles(
			[
				response('alice', ['Music\\X\\07 - Shoot Em Up.mp3']),
				response('bob', ['Other\\Chris Webby\\Shoot Em Up.flac'])
			],
			song
		);

		expect(ranked.map((entry) => entry.username)).toEqual(['alice', 'bob']);
		expect(ranked[0].file.filename).toBe('Music\\X\\07 - Shoot Em Up.mp3');
	});

	it('drops a file whose name is a different song', () => {
		const ranked = rankTrackFiles(
			[response('alice', ['Music\\X\\01 - Best In The Burbs.mp3'])],
			song
		);
		expect(ranked).toHaveLength(0);
	});

	it('drops an exact name whose running time belongs to another recording', () => {
		const ranked = rankTrackFiles(
			[
				response('alice', ['Music\\X\\Shoot Em Up.mp3'], {
					files: [{ filename: 'Music\\X\\Shoot Em Up.mp3', size: 1000, length: 900 }]
				})
			],
			song
		);
		expect(ranked).toHaveLength(0);
	});

	it('prefers the better copy when two peers match equally well', () => {
		const ranked = rankTrackFiles(
			[
				response('weak', ['A\\Shoot Em Up.mp3'], {
					files: [{ filename: 'A\\Shoot Em Up.mp3', size: 4_000_000, length: 200 }]
				}),
				response('strong', ['B\\Shoot Em Up.flac'], {
					files: [{ filename: 'B\\Shoot Em Up.flac', size: 30_000_000, length: 200 }]
				})
			],
			song
		);
		expect(ranked.map((entry) => entry.username)).toEqual(['strong', 'weak']);
	});

	it('ignores a locked file', () => {
		const ranked = rankTrackFiles(
			[
				response('alice', ['A\\Shoot Em Up.mp3'], {
					files: [{ filename: 'A\\Shoot Em Up.mp3', size: 10, length: 200, isLocked: true }]
				})
			],
			song
		);
		expect(ranked).toHaveLength(0);
	});
});

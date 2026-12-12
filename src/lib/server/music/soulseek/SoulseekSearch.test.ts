import { describe, expect, it } from 'vitest';
import {
	burstDelayMs,
	candidateTitle,
	groupResponses,
	matchAlbumFiles,
	queryVariants,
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

describe('queryVariants', () => {
	it('asks the honest query first and the album alone second', () => {
		expect(queryVariants({ artist: 'Chris Webby', album: 'Optimus Rhyme' })).toEqual([
			'Chris Webby Optimus Rhyme',
			'Optimus Rhyme'
		]);
	});

	it('drops punctuation the way Soulseek splits names', () => {
		expect(queryVariants({ artist: "Sgt. Pepper's", album: 'Lonely Hearts Club' })).toEqual([
			'Sgt Pepper s Lonely Hearts Club',
			'Lonely Hearts Club'
		]);
	});

	it('adds the song rungs for a track search and keeps the list deduplicated', () => {
		const variants = queryVariants({
			artist: 'Chris Webby',
			album: 'Optimus Rhyme',
			track: 'Best In The Burbs'
		});
		expect(variants).toEqual([
			'Chris Webby Optimus Rhyme',
			'Optimus Rhyme',
			'Chris Webby Best In The Burbs',
			'Optimus Rhyme Best In The Burbs'
		]);
		expect(new Set(variants).size).toBe(variants.length);
	});
});

describe('burstDelayMs', () => {
	const windowMs = 220_000;
	const now = 1_000_000;

	it('does not wait while the account is under its budget', () => {
		expect(burstDelayMs([now - 1_000, now - 2_000], now, windowMs, 25)).toBe(0);
		// 24 starts, budget 25: this one fits without waiting.
		const twentyFour = Array.from({ length: 24 }, (_, index) => now - index * 1_000);
		expect(burstDelayMs(twentyFour, now, windowMs, 25)).toBe(0);
	});

	it('waits until enough of the oldest searches leave the window', () => {
		// Budget spent: the oldest (210 s old) has to expire first.
		const atBudget = [now - 210_000, now - 205_000, now - 200_000];
		expect(burstDelayMs(atBudget, now, 220_000, 3)).toBe(10_000);

		// One over the budget: two have to expire, so it waits for the second.
		const overBudget = [now - 210_000, now - 205_000, now - 200_000, now - 100_000];
		expect(burstDelayMs(overBudget, now, 220_000, 3)).toBe(15_000);
	});

	it('ignores searches that already fell out of the window', () => {
		const stamps = [now - windowMs - 5_000, now - 1_000];
		expect(burstDelayMs(stamps, now, windowMs, 2)).toBe(0);
	});
});

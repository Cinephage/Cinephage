import { describe, expect, it, vi } from 'vitest';

vi.mock('#lib/server/db/index.js', () => ({ db: {} }));

const { albumRelevance, bestAlbumMatch, trackRelevance } = await import('./MusicSearchService.js');
const { releaseMatchesAlbum } = await import('./MusicAutoSearch.js');
const { artistMatches, matchFilesToTracks, normalizeForMatch } =
	await import('./track-matching.js');
const { pickBestCandidate } = await import('./playback/match.js');
const { parseYoutubeEntry } = await import('./playlists/sources/youtube.js');
const { albumCacheKey, artistCacheKey, songCacheKey } = await import('./playlists/cache.js');
const { matchAlbumFiles, rankTrackFiles } = await import('./soulseek/SoulseekSearch.js');

/** Script, artist, album, another artist, another album. */
const NAMES = [
	['Russian', 'Стеклянный Маяк', 'Тихий Берег', 'Дальний Свет', 'Белая Ночь'],
	['Greek', 'Γυάλινος Φάρος', 'Ήσυχη Ακτή', 'Μακρινό Φως', 'Λευκή Νύχτα'],
	['Japanese', '硝子の灯台', '静かな海', '遠い光', '白い夜'],
	['Chinese', '玻璃灯塔', '安静的海', '远方的光', '白色的夜'],
	['Korean', '유리 등대', '조용한 바다', '먼 빛', '하얀 밤'],
	['Arabic', 'منارة الزجاج', 'البحر الهادئ', 'ضوء بعيد', 'ليلة بيضاء'],
	['Hebrew', 'מגדלור זכוכית', 'חוף שקט', 'אור רחוק', 'לילה לבן'],
	['Hindi', 'कांच मीनार', 'शांत किनारा', 'दूर रोशनी', 'सफ़ेद रात'],
	['Thai', 'ประภาคารแก้ว', 'ทะเลเงียบ', 'แสงไกล', 'คืนสีขาว'],
	['Georgian', 'მინის შუქურა', 'წყნარი ნაპირი', 'შორეული შუქი', 'თეთრი ღამე']
] as const;

describe.each(NAMES)('%s names', (_script, artist, album, otherArtist, otherAlbum) => {
	const release = `${artist} - ${album} (1988) [FLAC]`;

	it('finds the album and nothing else', () => {
		expect(albumRelevance(release, album)).toBe(1);
		expect(trackRelevance(release, album, 'Unrelated')).toBe(1);
		expect(trackRelevance(release, otherAlbum, album)).toBe(0.9);
		expect(albumRelevance(`${artist} - ${otherAlbum} (1988) [FLAC]`, album)).toBeLessThan(0.5);
		expect(bestAlbumMatch(release, [other(otherAlbum), other(album)])?.albumTitle).toBe(album);
	});

	it('takes only the album of that artist unattended', () => {
		expect(releaseMatchesAlbum(album, release, artist)).toBe(true);
		expect(releaseMatchesAlbum(album, release.normalize('NFD'), artist)).toBe(true);
		expect(releaseMatchesAlbum(album, release, otherArtist)).toBe(false);
		expect(releaseMatchesAlbum(otherAlbum, release, artist)).toBe(false);
	});

	it('does not take a release for the number in the title alone', () => {
		const other = 'Paper Lanterns - Glass Harbour 1988 FLAC';
		expect(releaseMatchesAlbum(`${album} 1988`, other, artist)).toBe(false);
		expect(albumRelevance(other, `${album} 1988`)).toBeLessThan(0.5);
	});

	it('links files to tracks by title', () => {
		const file = (title: string) => ({
			fileName: `${title}.flac`,
			title,
			discNumber: null,
			trackNumber: null
		});
		const track = (id: string, title: string) => ({ id, title, discNumber: 1, trackNumber: null });
		const { matches } = matchFilesToTracks(
			[file(otherAlbum), file(album)],
			[track('a', album), track('b', otherAlbum)]
		);
		expect(matches.map((match) => match.trackId)).toEqual(['b', 'a']);
	});

	it('tells artists apart', () => {
		expect(artistMatches([artist], artist)).toBe(true);
		expect(artistMatches([artist], otherArtist)).toBe(false);
		expect(normalizeForMatch(artist)).not.toBe('');
	});

	it('remembers each lookup under its own key', () => {
		expect(artistCacheKey(artist)).not.toBe(artistCacheKey(otherArtist));
		expect(albumCacheKey(artist, album)).not.toBe(albumCacheKey(artist, otherAlbum));
		expect(songCacheKey(artist, album)).not.toBe(songCacheKey(otherArtist, album));
	});

	it('picks the video of the song', () => {
		const video = (id: string, title: string) => ({ id, title, duration: 200, channel: artist });
		const picked = pickBestCandidate(
			[video('wrong', `${artist} - ${otherAlbum}`), video('right', `${artist} - ${album}`)],
			{ title: album, artist, duration: 200 }
		);
		expect(picked?.id).toBe('right');
		expect(parseYoutubeEntry(`${album} - ${artist}`, artist)).toEqual({
			title: album,
			artists: [artist]
		});
	});

	it('finds the song in the files of a Soulseek peer', () => {
		const files = [otherAlbum, album].map((title, index) => ({
			filename: `${artist}\\${album}\\0${index + 1} - ${title}.flac`,
			size: 1000
		}));
		const peer = { username: 'peer', files, hasFreeUploadSlot: true, queueLength: 0 };
		const response = { ...peer, uploadSpeed: 0 };
		expect(
			rankTrackFiles([response], { title: album, duration: null }).map(({ file }) => file)
		).toEqual([files[1]]);
		const group = { ...peer, directory: album };
		const wanted = [album, otherAlbum].map((title) => ({
			title,
			discNumber: 1,
			trackNumber: null,
			duration: null
		}));
		expect(matchAlbumFiles(group, wanted).files).toEqual([files[1], files[0]]);
	});
});

function other(title: string) {
	return { id: title, title };
}

describe('names in two scripts', () => {
	it.each([
		['a Latin album among Russian words', 'Glass Harbour', '(Рок) Paper Lanterns - Glass Harbour'],
		['a Latin release of a title in two scripts', '残夢 Zanmu', 'Paper Lanterns - Zanmu 2016']
	])('finds %s', (_case, album, release) => {
		expect(releaseMatchesAlbum(album, release, 'Paper Lanterns')).toBe(true);
		expect(albumRelevance(release, album)).toBe(1);
	});

	it('takes a Latin release of an artist stored in another script, as it cannot compare them', () => {
		const release = 'Garasu no Todai - First Harbour 1999 FLAC';
		expect(releaseMatchesAlbum('First Harbour', release, '硝子の灯台')).toBe(true);
		expect(releaseMatchesAlbum('First Harbour', `(J-Pop, Рок) ${release}`, '硝子の灯台')).toBe(
			true
		);
	});

	it('still looks for an artist named by a number', () => {
		expect(releaseMatchesAlbum('Harbour', '311 - Harbour 1995', '311')).toBe(true);
		expect(releaseMatchesAlbum('Harbour', 'Paper Lanterns - Harbour 1995', '311')).toBe(false);
	});

	it('knows a name of one ideograph', () => {
		expect(releaseMatchesAlbum('Harbour', '嵐 - Harbour', '嵐')).toBe(true);
		expect(releaseMatchesAlbum('Harbour', '遠い光 - Harbour', '嵐')).toBe(false);
	});
});

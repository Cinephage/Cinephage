import { describe, expect, it, vi } from 'vitest';

vi.mock('#lib/server/db/index.js', () => ({ db: {} }));

const { isMisnumbered, isNumberedLikeFiles } = await import('./file-numbering.js');

/** An episode is a letter, a season a string of them. By default each airs a week after the last. */
type Seasons = Record<number, string>;
const weekly = (letter: string) =>
	new Date(Date.UTC(2020, 0, 1 + 7 * letter.charCodeAt(0))).toISOString().slice(0, 10);

const numbered = (seasons: Seasons, airDateOf: (letter: string) => string | null = weekly) =>
	Object.entries(seasons).flatMap(([season, letters]) =>
		[...letters].map((letter, index) => ({
			seasonNumber: Number(season),
			episodeNumber: index + 1,
			airDate: airDateOf(letter),
			tmdbId: letter.charCodeAt(0)
		}))
	);

const daily = (letter: string) =>
	new Date(Date.UTC(2020, 0, 1 + letter.charCodeAt(0))).toISOString().slice(0, 10);
const moved = (airDateOf: (letter: string) => string, days: number) => (letter: string) =>
	new Date(new Date(airDateOf(letter)).getTime() + days * 86_400_000).toISOString().slice(0, 10);
const without = (missing: string) => (letter: string) =>
	letter === missing ? null : weekly(letter);

describe('isMisnumbered', () => {
	it.each<[string, Seasons, Seasons, boolean]>([
		['the same seasons', { 1: 'AB', 2: 'CD' }, { 1: 'AB', 2: 'CD' }, false],
		['a listing with newer episodes', { 1: 'AB' }, { 1: 'ABC', 2: 'D' }, false],
		['seasons cut at another place', { 1: 'AB', 2: 'CD' }, { 1: 'ABC', 2: 'D' }, true],
		['another sequence in a season', { 1: 'AB' }, { 1: 'BA' }, true],
		['a special among the files', { 1: 'ASB' }, { 0: 'S', 1: 'AB' }, true],
		['an episode the listing does not have', { 1: 'ABC' }, { 1: 'AB' }, true],
		['only specials', { 0: 'S' }, { 1: 'AB' }, false]
	])('%s', (_, files, listing, expected) => {
		expect(isMisnumbered(numbered(files), numbered(listing))).toBe(expected);
	});

	it('leaves out an episode that has not aired or has no date', () => {
		const files = numbered({ 1: 'ABCD' }, (letter) =>
			letter === 'C' ? '2999-01-01' : letter === 'D' ? null : weekly(letter)
		);

		expect(isMisnumbered(files, numbered({ 1: 'AB' }))).toBe(false);
	});

	it.each([1, -1])(
		'takes a listing that dates the whole show %i day off, also a daily one',
		(days) => {
			for (const airDateOf of [weekly, daily]) {
				const files = numbered({ 1: 'ABC', 2: 'DE' }, airDateOf);
				const dayOff = moved(airDateOf, days);

				expect(isMisnumbered(files, numbered({ 1: 'ABC', 2: 'DE' }, dayOff))).toBe(false);
				expect(isMisnumbered(files, numbered({ 1: 'AB', 2: 'CDE' }, dayOff))).toBe(true);
			}
		}
	);

	it('only minds an episode TMDB has no date for when it has the day of the file elsewhere', () => {
		const listing = numbered({ 1: 'ABC', 2: 'D' }, without('D'));

		expect(isMisnumbered(numbered({ 1: 'ABC', 2: 'D' }), listing)).toBe(false);
		expect(isMisnumbered(numbered({ 1: 'AB', 2: 'C' }), listing)).toBe(true);
	});

	it('takes an episode TMDB has no date for as one more of a day', () => {
		const atSonarr = (letter: string) => weekly(letter === 'D' ? 'C' : letter);
		const files = numbered({ 1: 'ABC', 2: 'D' }, atSonarr);

		expect(isMisnumbered(files, numbered({ 1: 'ABC', 2: 'D' }, without('D')))).toBe(false);
	});

	it('does not mind a single date TMDB does not have', () => {
		const files = numbered({ 1: 'ABC' }, (letter) =>
			letter === 'B' ? '2021-12-24' : weekly(letter)
		);

		expect(isMisnumbered(files, numbered({ 1: 'ABC' }))).toBe(false);
	});

	it('counts a file without a date by its number', () => {
		const files = numbered({ 1: 'AB', 2: 'CD' }, () => null).map((file) => ({
			...file,
			hasFile: true
		}));

		expect(isMisnumbered(files, numbered({ 1: 'AB', 2: 'CD' }))).toBe(false);
		expect(isMisnumbered(files, numbered({ 1: 'ABC', 2: 'D' }))).toBe(true);
	});
});

describe('isNumberedLikeFiles', () => {
	const files = { 1: 'AB', 2: 'CD' };
	const listing = { 0: 'S', 1: 'ABC', 2: 'D' };
	const compare = (order: Seasons, own = numbered(files), listed = numbered(listing)) =>
		isNumberedLikeFiles(own, numbered(order), listed);

	it.each<[string, Seasons, boolean]>([
		['the seasons of the files', { 1: 'AB', 2: 'CD' }, true],
		['seasons cut at yet another place', { 1: 'A', 2: 'BCD' }, false],
		['seasons of that size with two episodes swapped', { 1: 'BA', 2: 'CD' }, false],
		['a special among the regular episodes', { 1: 'AS', 2: 'BCD' }, false],
		['a regular episode among the specials', { 0: 'SA', 1: 'B', 2: 'CD' }, false],
		['fewer episodes', { 1: 'AB', 2: 'C' }, false],
		['an episode the listing does not have', { 1: 'AB', 2: 'CDX' }, false]
	])('%s', (_, order, expected) => {
		expect(compare(order)).toBe(expected);
	});

	it('tells seasons apart that were each released at once', () => {
		const bySeason = (letter: string) => ('AB'.includes(letter) ? '2020-01-01' : '2021-01-01');
		const own = numbered(files, bySeason);
		const listed = numbered({ 1: 'ABC', 2: 'D' }, bySeason);

		expect(isMisnumbered(own, listed)).toBe(true);
		expect(isNumberedLikeFiles(own, numbered(files, bySeason), listed)).toBe(true);
	});

	it('takes the seasons of a running show whose next episode TMDB has no date for', () => {
		const atTmdb = without('D');

		expect(
			isNumberedLikeFiles(
				numbered({ 1: 'AB', 2: 'C' }),
				numbered(files, atTmdb),
				numbered(listing, atTmdb)
			)
		).toBe(true);
	});

	it.each([1, -1])('takes a weekly show dated %i day off, but not a daily one', (days) => {
		const inOrder = (airDateOf: (letter: string) => string) => {
			const dayOff = moved(airDateOf, days);
			return isNumberedLikeFiles(
				numbered(files, airDateOf),
				numbered(files, dayOff),
				numbered(listing, dayOff)
			);
		};

		expect(inOrder(weekly)).toBe(true);
		expect(inOrder(daily)).toBe(false);
	});

	it('does not ask for the dates of episodes that keep their number', () => {
		const atTmdb = (letter: string) =>
			'AB'.includes(letter) ? moved(weekly, 1)(letter) : weekly(letter);

		expect(
			isNumberedLikeFiles(numbered(files), numbered(files, atTmdb), numbered(listing, atTmdb))
		).toBe(true);
	});

	it('asks for the date of an episode whose number the listing does not have', () => {
		const inOrder = (airDateOf: (letter: string) => string | null) =>
			isNumberedLikeFiles(
				numbered(files, airDateOf).map((file) => ({ ...file, hasFile: true })),
				numbered(files),
				numbered({ 1: 'ABCD' })
			);

		expect(inOrder(weekly)).toBe(true);
		expect(inOrder(without('D'))).toBe(false);
	});

	it('does not take an order that leaves other files wrong', () => {
		const own = { 1: 'BA', 2: 'CD' };

		expect(compare({ 1: 'AB', 2: 'CD' }, numbered(own))).toBe(false);
	});

	it('does not count a special among the episodes of a day', () => {
		const atTmdb = (letter: string) => weekly(letter === 'S' ? 'C' : letter);

		expect(
			isNumberedLikeFiles(
				numbered(files),
				numbered({ 0: 'S', ...files }, atTmdb),
				numbered(listing, atTmdb)
			)
		).toBe(true);
	});

	describe('an episode of season 2 that the listing has right', () => {
		// Sonarr counts C as a special, so D is S02E01 for the files as in the listing.
		const own = { 1: 'AB', 2: 'D', 3: 'EFG' };
		const listed = { 1: 'ABC', 2: 'DEF', 3: 'G' };
		const order = { 1: 'AB', 2: 'CD', 3: 'EFG' };
		const together = (letter: string) => weekly(letter === 'C' ? 'D' : letter);

		it.each<[string, (letter: string) => string | null, (letter: string) => string | null]>([
			['with all dates', weekly, weekly],
			['when TMDB has no date for the other episode', weekly, without('C')],
			['when the file has no date', without('D'), weekly],
			['when TMDB has both on one day', weekly, together]
		])('is not moved %s', (_, atSonarr, atTmdb) => {
			const withFiles = numbered(own, atSonarr).map((file) => ({ ...file, hasFile: true }));

			expect(isMisnumbered(withFiles, numbered(listed, atTmdb))).toBe(true);
			expect(
				isNumberedLikeFiles(withFiles, numbered(order, atTmdb), numbered(listed, atTmdb))
			).toBe(false);
		});
	});

	it('does not take the neighbours of a daily show for its episodes', () => {
		// Sonarr counts A as a special.
		expect(
			isNumberedLikeFiles(
				numbered({ 1: 'BC', 2: 'DE' }, daily),
				numbered({ 1: 'AB', 2: 'CDE' }, daily),
				numbered({ 1: 'ABC', 2: 'DE' }, daily)
			)
		).toBe(false);
	});

	it('does not take an order on the size of its seasons alone', () => {
		const undated = numbered(files, () => null).map((file) => ({ ...file, hasFile: true }));

		expect(compare(files, undated)).toBe(false);
		expect(
			isNumberedLikeFiles(
				undated,
				numbered(files, () => null),
				numbered(listing, () => null)
			)
		).toBe(false);
	});

	it('does not give an episode TMDB does not know the number of another', () => {
		const own = numbered({ 1: 'ABCX' });
		const listed = numbered({ 1: 'ABC', 2: 'DE' });

		expect(isMisnumbered(own, listed)).toBe(true);
		expect(compare({ 1: 'ABCDE' }, own, listed)).toBe(false);
	});

	it('does not move the file of a special', () => {
		const [special] = numbered({ 0: 'S' });
		const own = [...numbered(files), { ...special, hasFile: true }];

		expect(compare({ 1: 'AB', 2: 'CD' }, own)).toBe(false);
		expect(compare({ 0: 'S', 1: 'AB', 2: 'CD' }, own)).toBe(true);
		expect(compare({ 1: 'AB', 2: 'CD' }, [...numbered(files), special])).toBe(true);
	});
});

import { describe, expect, it } from 'vitest';
import {
	matchReleaseToTarget,
	matchTitleContainment,
	normalizeIdentityTitle,
	releaseTitleNames,
	titleTokens
} from './release-identity.js';

describe('titleTokens', () => {
	it('folds diacritics, punctuation and case', () => {
		expect(titleTokens('The Déjà-Vu: A Movie!')).toEqual(['deja', 'vu', 'a', 'movie']);
	});

	it('drops leading articles only', () => {
		expect(titleTokens('A Quiet Place')).toEqual(['quiet', 'place']);
		expect(titleTokens('Lion King, The')).toEqual(['lion', 'king', 'the']);
	});

	it('handles unicode scripts', () => {
		// й NFD-folds to и + combining breve, which the diacritic strip removes.
		expect(titleTokens('Демон-слээйер')).toEqual(['демон', 'слээиер']);
	});
});

describe('normalizeIdentityTitle', () => {
	it('produces de-punctuated joined form', () => {
		expect(normalizeIdentityTitle('Spider-Man: No Way Home')).toBe('spidermannowayhome');
	});
});

describe('matchReleaseToTarget', () => {
	it('matches exact normalized titles', () => {
		const result = matchReleaseToTarget({
			releaseTitle: 'Spider-Man No Way Home',
			targetTitles: ['Spider-Man: No Way Home'],
			releaseYear: 2021,
			targetYear: 2021
		});
		expect(result.matched).toBe(true);
		expect(result.method).toBe('exact');
	});

	it('matches via similarity across punctuation and articles', () => {
		const result = matchReleaseToTarget({
			releaseTitle: 'Mission Impossible Fallout',
			targetTitles: ['Mission: Impossible - Fallout'],
			releaseYear: 2018,
			targetYear: 2018
		});
		expect(result.matched).toBe(true);
	});

	it('matches against any candidate (original title, alternates)', () => {
		const result = matchReleaseToTarget({
			releaseTitle: 'Case Closed',
			targetTitles: ['Detective Conan', 'Case Closed'],
			targetYear: 1996
		});
		expect(result.matched).toBe(true);
	});

	// The 2026-09-17 incident: substring containment matched "Halloween"
	// (1978) to "Detective Conan: The Bride of Halloween" (2022).
	it('rejects Halloween vs Detective Conan: The Bride of Halloween', () => {
		const result = matchReleaseToTarget({
			releaseTitle: 'Detective Conan The Bride of Halloween',
			targetTitles: ['Halloween'],
			releaseYear: 2022,
			targetYear: 1978
		});
		expect(result.matched).toBe(false);
		// Title similarity is far below threshold, so the title check fails
		// before year arbitration is even reached.
		expect(result.reason).toBe('title_mismatch');
	});

	it('rejects Halloween vs Bride of Halloween even without years', () => {
		const result = matchReleaseToTarget({
			releaseTitle: 'Detective Conan The Bride of Halloween',
			targetTitles: ['Halloween']
		});
		expect(result.matched).toBe(false);
		expect(result.reason).toBe('title_mismatch');
	});

	it('rejects Blade vs Blade Runner (token containment is not identity)', () => {
		const result = matchReleaseToTarget({
			releaseTitle: 'Blade Runner 2049',
			targetTitles: ['Blade'],
			releaseYear: 2017,
			targetYear: 1998
		});
		expect(result.matched).toBe(false);
	});

	it('rejects Blade vs Blade Runner even with no year evidence', () => {
		const result = matchReleaseToTarget({
			releaseTitle: 'Blade Runner',
			targetTitles: ['Blade']
		});
		expect(result.matched).toBe(false);
		expect(result.reason).toBe('title_mismatch');
	});

	it('rejects Dune vs Dune Part Two', () => {
		const result = matchReleaseToTarget({
			releaseTitle: 'Dune Part Two',
			targetTitles: ['Dune'],
			releaseYear: 2024,
			targetYear: 2021
		});
		expect(result.matched).toBe(false);
	});

	it('rejects on year mismatch beyond ±1', () => {
		const result = matchReleaseToTarget({
			releaseTitle: 'Halloween',
			targetTitles: ['Halloween'],
			releaseYear: 2018,
			targetYear: 1978
		});
		expect(result.matched).toBe(false);
		expect(result.reason).toBe('year_mismatch');
	});

	it('tolerates ±1 year (festival vs wide release)', () => {
		const result = matchReleaseToTarget({
			releaseTitle: 'Halloween',
			targetTitles: ['Halloween'],
			releaseYear: 1979,
			targetYear: 1978
		});
		expect(result.matched).toBe(true);
	});

	it('forward-drift mode accepts later years for season packs', () => {
		const result = matchReleaseToTarget({
			releaseTitle: 'Show Name',
			targetTitles: ['Show Name'],
			releaseYear: 2017,
			targetYear: 2015,
			yearMode: 'forward-drift'
		});
		expect(result.matched).toBe(true);
	});

	it('forward-drift mode still rejects earlier years', () => {
		const result = matchReleaseToTarget({
			releaseTitle: 'Show Name',
			targetTitles: ['Show Name'],
			releaseYear: 2013,
			targetYear: 2015,
			yearMode: 'forward-drift'
		});
		expect(result.matched).toBe(false);
		expect(result.reason).toBe('year_mismatch');
	});

	it('missing year on either side is not a mismatch (caller policy decides)', () => {
		const result = matchReleaseToTarget({
			releaseTitle: 'Halloween',
			targetTitles: ['Halloween'],
			releaseYear: undefined,
			targetYear: 1978
		});
		expect(result.matched).toBe(true);
	});

	it('returns no_candidates for empty target list', () => {
		const result = matchReleaseToTarget({
			releaseTitle: 'Anything',
			targetTitles: ['  ']
		});
		expect(result.matched).toBe(false);
		expect(result.reason).toBe('no_candidates');
	});

	it('rejects unmappable localized titles instead of passing them', () => {
		const result = matchReleaseToTarget({
			releaseTitle: 'Невеста Хэллоуина',
			targetTitles: ['Halloween']
		});
		expect(result.matched).toBe(false);
	});

	it('matches localized titles when the alternate title is a candidate', () => {
		const result = matchReleaseToTarget({
			releaseTitle: 'Невеста Хэллоуина',
			targetTitles: ['Detective Conan: The Bride of Halloween', 'Невеста Хэллоуина']
		});
		expect(result.matched).toBe(true);
		expect(result.method).toBe('exact');
	});

	it('matches a dual-language release title against its primary segment (GitHub report)', () => {
		// The release joins a Russian primary title with its English
		// alternate via " / "; comparing the whole string against the
		// library's Russian-only title dragged similarity down to 0.65
		// (below the 0.7 threshold) because of the extra English tokens.
		const result = matchReleaseToTarget({
			releaseTitle: 'Зловещие Мертвецы 3: Армия Тьмы / Army of Darkness',
			targetTitles: ['Зловещие мертвецы 3: Армия тьмы'],
			releaseYear: 1992,
			targetYear: 1992
		});
		expect(result.matched).toBe(true);
		expect(result.method).toBe('exact');
		expect(result.bestSimilarity).toBe(1);
	});

	it('matches a dual-language release title against its alternate segment', () => {
		// Same join format, but this time the LIBRARY title is the English
		// one; the primary (Russian) segment alone would score low, so the
		// alternate segment must be tried too.
		const result = matchReleaseToTarget({
			releaseTitle: 'Сталкер / Stalker',
			targetTitles: ['Stalker'],
			releaseYear: 1979,
			targetYear: 1979
		});
		expect(result.matched).toBe(true);
		expect(result.method).toBe('exact');
	});
});

describe('dual-named releases', () => {
	const slime = 'That Time I Got Reincarnated as a Slime';
	const matches = (releaseTitle: string, ...targetTitles: string[]) =>
		matchReleaseToTarget({ releaseTitle, targetTitles }).matched;

	it('matches the name in parentheses (GitHub #1005)', () => {
		expect(matches(`Tensei Shitara Slime Datta Ken (${slime})`, slime)).toBe(true);
	});

	it('ignores the bracket the parser leaves behind on a pack', () => {
		expect(matches(`Tensei Shitara Slime Datta Ken (${slime}) (`, slime)).toBe(true);
		expect(matches(`Tensei Shitara Slime Datta Ken (${slime}) [`, slime)).toBe(true);
	});

	it('matches names joined with "|" or "AKA"', () => {
		expect(matches(`Tensei Shitara Slime Datta Ken | ${slime}`, slime)).toBe(true);
		expect(matches('Cidade De Deus Aka City of God', 'City of God')).toBe(true);
	});

	it('does not take a qualifier in parentheses for a second name', () => {
		expect(matches('Ghost in the Shell (Stand Alone Complex)', 'Ghost in the Shell')).toBe(false);
		expect(matches('Dune (Part Two)', 'Dune')).toBe(false);
	});

	it('does not trust a single word in parentheses on its own', () => {
		expect(matches('Detective Conan (Halloween)', 'Halloween')).toBe(false);
	});

	it('takes both names when both are titles of the target', () => {
		const names = releaseTitleNames('Sousou No Frieren (Frieren)', [
			'Frieren',
			'Sousou no Frieren'
		]);
		expect(names).toEqual(['Sousou No Frieren (Frieren)', 'Frieren', 'Sousou No Frieren']);
	});

	it('does not take a film for its series because of the name in parentheses', () => {
		const series = ['Demon Slayer: Kimetsu no Yaiba', 'Demon Slayer', 'Kimetsu no Yaiba'];
		for (const film of [
			'Demon Slayer Infinity Castle Part 1 (Kimetsu No Yaiba)',
			'Kimetsu No Yaiba the Movie - Infinity Castle Part 1 (Demon Slayer)'
		]) {
			expect(matches(film, ...series)).toBe(false);
			expect(matches(film, 'Demon Slayer')).toBe(false);
		}
		expect(
			matches(
				'Attack on Titan - the Last Attack (Shingeki No Kyojin) (',
				'Attack on Titan',
				'Shingeki no Kyojin'
			)
		).toBe(false);
	});

	it('still matches a film when both names say so', () => {
		expect(
			matches(
				'Gekijouban Chainsaw Man: Reze Hen (Chainsaw Man the Movie: Reze Arc) [',
				'Chainsaw Man – The Movie: Reze Arc'
			)
		).toBe(true);
	});

	it('leaves out the release details after the last name', () => {
		expect(
			matches('Kimi No Na Wa | Your Name [dual Audio 10bit Bd1080p][hevc-x265]', 'Your Name.')
		).toBe(true);
	});

	it('does not drop a bracket from a title with a single name', () => {
		expect(matches('Ghost in the Shell [Stand Alone Complex]', 'Ghost in the Shell')).toBe(false);
	});

	describe('with a season, an episode or a year in the release', () => {
		const matchesWithEvidence = (releaseTitle: string, ...targetTitles: string[]) =>
			matchReleaseToTarget({ releaseTitle, targetTitles, hasEvidence: true }).matched;

		it.each([
			['Attack on Titan', 'Shingeki no Kyojin'],
			['Your Name.', 'Kimi no Na wa'],
			["Frieren: Beyond Journey's End", 'Sousou no Frieren'],
			['My Hero Academia', 'Boku no Hero Academia'],
			['Assassination Classroom', 'Ansatsu Kyoushitsu'],
			[slime, 'Tensei Shitara Slime Datta Ken']
		])('takes "%s (%s)" without knowing the romaji title', (english, romaji) => {
			expect(matchesWithEvidence(`${english} (${romaji})`, english)).toBe(true);
			expect(matches(`${english} (${romaji})`, english)).toBe(false);
		});

		it.each([
			['Ghost in the Shell', 'Stand Alone Complex'],
			['Fullmetal Alchemist', 'Brotherhood Edition'],
			['Dune', 'Part Two'],
			['Demon Slayer', 'Mugen Ressha-hen'],
			['Some Show', 'There Is No Game'],
			['Some Show', 'Edicao de Luxo'],
			['Some Show', 'The Movie']
		])('still refuses the qualifier in "%s (%s)"', (title, qualifier) => {
			expect(matchesWithEvidence(`${title} (${qualifier})`, title)).toBe(false);
		});

		it('takes a season with a subtitle of its own', () => {
			const known = ['Food Wars!', 'Shokugeki no Souma'];
			const release = 'Shokugeki No Souma: Shin No Sara (food Wars!)';
			expect(matchesWithEvidence(release, ...known)).toBe(true);
			expect(matches(release, ...known)).toBe(false);
		});

		it('still refuses another show that only starts with the same words', () => {
			expect(
				matchesWithEvidence(
					'Attack on Titan Junior High (Shingeki no Kyojin)',
					'Attack on Titan',
					'Shingeki no Kyojin'
				)
			).toBe(false);
		});
	});

	it('reads a name full of brackets in no time', () => {
		const started = performance.now();
		releaseTitleNames('Show | a' + ' [ '.repeat(500) + ']]x', ['Show']);
		expect(performance.now() - started).toBeLessThan(500);
	});

	it('does not match when more title follows the parentheses', () => {
		expect(matches('Kimetsu No Yaiba (Demon Slayer) Mugen Train', 'Demon Slayer')).toBe(false);
	});
});

describe('matchTitleContainment (display-only)', () => {
	it('allows one extra descriptor token on multi-token titles', () => {
		expect(matchTitleContainment('Show Name Special', 'Show Name').contained).toBe(true);
	});

	it('never contains single-token titles', () => {
		expect(matchTitleContainment('Blade Runner', 'Blade').contained).toBe(false);
		expect(
			matchTitleContainment('Detective Conan The Bride of Halloween', 'Halloween').contained
		).toBe(false);
	});

	it('rejects containment with more than one extra token', () => {
		expect(matchTitleContainment('Show Name Very Special Edition', 'Show Name').contained).toBe(
			false
		);
	});

	it('is order agnostic', () => {
		expect(matchTitleContainment('Show Name', 'Show Name Special').contained).toBe(true);
	});
});

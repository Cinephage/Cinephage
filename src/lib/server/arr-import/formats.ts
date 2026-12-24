/**
 * Translates the custom formats of Radarr and Sonarr.
 *
 * A format that cannot be translated whole is left out: with a condition
 * missing it would match, and score, releases it was never meant for.
 */

import { createSafeRegex } from '#lib/server/indexers/engine/safeRegex.js';
import type { FormatCondition, Source } from '#lib/server/scoring/types.js';
import type { ArrApp, ArrFormatIssue } from '#lib/shared/arr-import.js';
import type { ArrFormat, ArrFormatSpecification } from './ArrClient.js';
import { toResolution } from './qualities.js';

export type ConvertedFormat = { conditions: FormatCondition[] } | { issue: ArrFormatIssue };

/** The numbers the apps give to where a release comes from. */
const SOURCES: Record<ArrApp, Record<number, Source>> = {
	radarr: {
		1: 'cam',
		2: 'telesync',
		3: 'telecine',
		5: 'dvd',
		6: 'hdtv',
		7: 'webdl',
		8: 'webrip',
		9: 'bluray'
	},
	sonarr: { 1: 'hdtv', 2: 'hdtv', 3: 'webdl', 4: 'webrip', 5: 'dvd', 6: 'bluray', 7: 'remux' }
};
const RADARR_REMUX = 5;
const RADARR_SCREENER = 2;

class Untranslatable extends Error {
	constructor(readonly issue: ArrFormatIssue) {
		super(issue);
	}
}

export interface FormatContext {
	app: ArrApp;
	/** Language tags by the number the app gives them. */
	languages: Map<number, string>;
}

type Detail = Omit<FormatCondition, 'name' | 'required' | 'negate'>;

function translate(spec: ArrFormatSpecification, { app, languages }: FormatContext): Detail {
	const field = (name: string) => spec.fields.find((candidate) => candidate.name === name)?.value;
	const value = field('value');
	const number = Number(value);
	switch (spec.implementation) {
		case 'ReleaseTitleSpecification':
		case 'EditionSpecification':
			return { type: 'release_title', pattern: checkPattern(value) };
		case 'ReleaseGroupSpecification':
			return { type: 'release_group', pattern: checkPattern(value) };
		case 'ResolutionSpecification': {
			const resolution = toResolution(number);
			if (!resolution) throw new Untranslatable('quality');
			return { type: 'resolution', resolution };
		}
		case 'SourceSpecification': {
			const source = SOURCES[app][number];
			if (!source) throw new Untranslatable('quality');
			return { type: 'source', source };
		}
		case 'QualityModifierSpecification':
			if (number === RADARR_REMUX) return { type: 'flag', flag: 'isRemux' };
			if (number === RADARR_SCREENER) return { type: 'source', source: 'screener' };
			throw new Untranslatable('quality');
		case 'LanguageSpecification': {
			if (number === -2) throw new Untranslatable('original_language');
			const language = languages.get(number);
			if (!language || field('exceptLanguage') === true) throw new Untranslatable('language');
			return { type: 'language', language };
		}
		default:
			// Indexer flags, sizes, years, release types: nothing here compares to them.
			throw new Untranslatable('condition');
	}
}

function checkPattern(value: unknown): string {
	if (typeof value !== 'string' || !createSafeRegex(value, 'i'))
		throw new Untranslatable('pattern');
	return value;
}

/**
 * The apps group conditions by kind. Within a group either all the required ones
 * hold, or - when none is required - any one of them; and every group has to
 * hold. Here there is a single list of alternatives for the whole format, so
 * further groups have to become one condition each.
 */
export function convertFormat(format: ArrFormat, context: FormatContext): ConvertedFormat {
	try {
		const required: FormatCondition[] = [];
		const alternatives: FormatCondition[][] = [];
		for (const group of Object.values(
			Object.groupBy(format.specifications, ({ implementation }) => implementation)
		)) {
			const mandatory = group!.filter((spec) => spec.required);
			const kept = mandatory.length > 0 ? mandatory : group!;
			const conditions = kept.map((spec) => ({
				name: spec.name,
				required: true,
				negate: spec.negate,
				...translate(spec, context)
			}));
			if (mandatory.length > 0 || conditions.length === 1) required.push(...conditions);
			else alternatives.push(conditions);
		}
		// "Bluray" and "remux" together say the same as "remux", which is a source here.
		const isRemux = required.some(({ flag, negate }) => flag === 'isRemux' && !negate);
		const conditions = required.filter(
			({ source, negate }) => !(isRemux && source === 'bluray' && !negate)
		);

		const merged = alternatives.length > 1 ? alternatives.map(mergePatterns) : [];
		const separate =
			alternatives.length > 1 ? alternatives.filter((_, i) => !merged[i]) : alternatives;
		if (separate.length > 1) throw new Untranslatable('combination');
		conditions.push(...merged.flatMap((condition) => condition ?? []));
		conditions.push(...separate.flat().map((condition) => ({ ...condition, required: false })));
		if (conditions.length === 0) throw new Untranslatable('condition');
		return { conditions };
	} catch (error) {
		if (error instanceof Untranslatable) return { issue: error.issue };
		throw error;
	}
}

/** One pattern for a list of alternative ones, or null when that cannot be. */
function mergePatterns(conditions: FormatCondition[]): FormatCondition | null {
	if (conditions.some(({ pattern, negate }) => !pattern || negate)) return null;
	const pattern = conditions.map(({ pattern }) => `(?:${pattern})`).join('|');
	return createSafeRegex(pattern, 'i') ? { ...conditions[0], pattern } : null;
}

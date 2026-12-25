import { describe, expect, it } from 'vitest';

import { joinIdList, matchOpFromRaw, splitIdList } from './ops.js';

describe('multi-value wire format', () => {
	it('reads either separator as the same id list', () => {
		expect(splitIdList('28,35')).toEqual(['28', '35']);
		expect(splitIdList('28|35')).toEqual(['28', '35']);
		expect(splitIdList('28|35,12')).toEqual(['28', '35', '12']);
		expect(splitIdList('')).toEqual([]);
		expect(splitIdList(null)).toEqual([]);
	});

	it('writes the separator that carries the operator', () => {
		expect(joinIdList(['28', '35'], 'all')).toBe('28,35');
		expect(joinIdList(['28', '35'], 'any')).toBe('28|35');
		expect(joinIdList(['28'], 'any')).toBe('28');
	});

	it('infers the operator from the separator, pipe winning a legacy mixed value', () => {
		expect(matchOpFromRaw('28,35')).toBe('all');
		expect(matchOpFromRaw('28|35')).toBe('any');
		expect(matchOpFromRaw('28|35,12')).toBe('any');
		expect(matchOpFromRaw('28')).toBe('all');
		expect(matchOpFromRaw(null)).toBe('all');
	});
});

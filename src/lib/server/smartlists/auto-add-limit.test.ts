import { describe, expect, it } from 'vitest';
import { autoAddLimitFor, DEFAULT_AUTO_ADD_LIMIT, MAX_AUTO_ADD_LIMIT } from './auto-add-limit.js';

describe('autoAddLimitFor', () => {
	it('uses the stored cap when it is valid', () => {
		expect(autoAddLimitFor({ autoAddLimit: 25 })).toBe(25);
		expect(autoAddLimitFor({ autoAddLimit: 1 })).toBe(1);
	});

	it('falls back to 10 before the column existed or for bad values', () => {
		expect(autoAddLimitFor({})).toBe(DEFAULT_AUTO_ADD_LIMIT);
		expect(autoAddLimitFor({ autoAddLimit: null })).toBe(DEFAULT_AUTO_ADD_LIMIT);
		expect(autoAddLimitFor({ autoAddLimit: Number.NaN })).toBe(DEFAULT_AUTO_ADD_LIMIT);
	});

	it('clamps to the supported range and rounds fractions', () => {
		expect(autoAddLimitFor({ autoAddLimit: 0 })).toBe(1);
		expect(autoAddLimitFor({ autoAddLimit: -5 })).toBe(1);
		expect(autoAddLimitFor({ autoAddLimit: 999 })).toBe(MAX_AUTO_ADD_LIMIT);
		expect(autoAddLimitFor({ autoAddLimit: 12.6 })).toBe(13);
	});
});

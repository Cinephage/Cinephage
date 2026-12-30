import { describe, expect, it } from 'vitest';
import { areDifferentTitles } from './title-mismatch.js';

describe('areDifferentTitles', () => {
	it.each([
		['The Lion King', 'lion king'],
		['Тихий Берег', 'Тихий берег!'],
		['Тихий Берег', 'Quiet Shore'],
		['Тихий Берег 2', 'Quiet Shore 2'],
		['静かな海', 'Тихий Берег'],
		['Тихий Берег', 'Тихий Берег Quiet Shore'],
		['Тихий Берег Quiet Shore', 'Quiet Shore']
	])('%s may be %s', (a, b) => {
		expect(areDifferentTitles(a, b)).toBe(false);
		expect(areDifferentTitles(b, a)).toBe(false);
	});

	it.each([
		['Quiet Shore', 'Far Light'],
		['1917', 'Far Light'],
		['Тихий Берег', 'Дальний Свет'],
		['静かな海', '遠い光'],
		['Тихий Берег Quiet Shore', 'Far Light']
	])('%s is not %s', (a, b) => {
		expect(areDifferentTitles(a, b)).toBe(true);
		expect(areDifferentTitles(b, a)).toBe(true);
	});
});

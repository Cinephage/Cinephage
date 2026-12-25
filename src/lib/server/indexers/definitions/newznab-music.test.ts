import { readFileSync } from 'node:fs';
import * as yaml from 'js-yaml';
import { describe, expect, it } from 'vitest';

describe.each(['newznab', 'torznab'])('%s definition', (name) => {
	const definition = yaml.load(readFileSync(`data/indexers/definitions/${name}.yaml`, 'utf8')) as {
		caps: {
			modes: Record<string, string[]>;
			categories: Record<string, string>;
			categorymappings: Array<{ id: string; cat: string }>;
		};
	};

	it('can be searched for music', () => {
		expect(definition.caps.modes['music-search']).toContain('q');
		expect(Object.keys(definition.caps.categories)).toEqual(
			expect.arrayContaining(['3000', '3010', '3040'])
		);
		expect(definition.caps.categorymappings).toContainEqual({ id: '3000', cat: 'Audio' });
	});
});

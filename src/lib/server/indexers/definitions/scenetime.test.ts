/** SceneTime pins its seeding floor: 1:1 or 72 hours, either satisfies. */

import { dirname, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { YamlDefinitionLoader } from '../loader/YamlDefinitionLoader.js';
import { declaredSeedLimits } from '../seedDefaults.js';

const definitionPath = resolve('data/indexers/definitions/scenetime.yaml');

async function loadDefinition() {
	const loader = new YamlDefinitionLoader(dirname(definitionPath));
	const result = await loader.loadOne(definitionPath);
	expect(result).not.toBeNull();
	return result!.definition;
}

describe('SceneTime definition', () => {
	it("declares the tracker's 1:1-or-72h seeding requirement", async () => {
		const definition = await loadDefinition();
		expect(definition.id).toBe('scenetime');
		expect(declaredSeedLimits(definition)).toEqual({
			ratio: '1.0',
			seedTimeMinutes: 4320 // 72 hours
		});
	});
});

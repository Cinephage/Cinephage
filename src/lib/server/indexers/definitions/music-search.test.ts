import { readdirSync, readFileSync } from 'node:fs';
import * as yaml from 'js-yaml';
import { describe, expect, it } from 'vitest';
import { RequestBuilder } from '#lib/server/indexers/runtime/RequestBuilder.js';
import { createTemplateEngine } from '#lib/server/indexers/engine/TemplateEngine.js';
import { createFilterEngine } from '#lib/server/indexers/engine/FilterEngine.js';
import { buildCapabilitiesFromYaml } from '#lib/server/indexers/capabilities.js';
import { SearchCapabilityChecker } from '#lib/server/indexers/runtime/SearchCapabilityChecker.js';
import { yamlDefinitionSchema } from '#lib/server/indexers/schema/yamlDefinition.js';

const DIR = 'data/indexers/definitions';
const musicDefinitions = readdirSync(DIR)
	.filter((file) => file.endsWith('.yaml'))
	.map(
		(file) =>
			yaml.load(readFileSync(`${DIR}/${file}`, 'utf8')) as {
				id: string;
				caps: { modes: Record<string, unknown> };
			}
	)
	// The streaming library is queried from the database, not through RequestBuilder.
	.filter((definition) => definition.id !== 'cinephage-stream')
	.filter((definition) => definition.caps.modes['music-search']);

const criteria = {
	searchType: 'music' as const,
	query: 'Artist Album',
	artist: 'Artist',
	album: 'Album',
	categories: [3000, 3010, 3040]
};

describe.each(musicDefinitions.map((d) => [d.id, d]))('%s music search', (_id, raw) => {
	const definition = yamlDefinitionSchema.parse(raw);

	// Declaring the mode without an audio category leaves the indexer silently skipped.
	it('is eligible and builds a request', () => {
		const capabilities = buildCapabilitiesFromYaml({
			...definition.caps,
			modes: definition.caps.modes ?? {}
		});
		expect(new SearchCapabilityChecker().canSearch(criteria, capabilities)).toBe(true);

		const templates = createTemplateEngine();
		const builder = new RequestBuilder(definition, templates, createFilterEngine(templates));
		expect(builder.buildSearchRequests(criteria).length).toBeGreaterThan(0);
	});
});

it('rutracker leaves a music search unscoped by forum', () => {
	const rutracker = musicDefinitions.find((definition) => definition.id === 'rutracker');
	const templates = createTemplateEngine();
	const builder = new RequestBuilder(
		yamlDefinitionSchema.parse(rutracker),
		templates,
		createFilterEngine(templates)
	);

	expect(builder.buildSearchRequests(criteria)[0].url).not.toContain('f[]=');
});

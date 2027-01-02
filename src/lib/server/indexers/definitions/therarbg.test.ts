import { dirname, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { FilterEngine } from '../engine/FilterEngine.js';
import { TemplateEngine } from '../engine/TemplateEngine.js';
import { RequestBuilder } from '../runtime/RequestBuilder.js';
import { YamlDefinitionLoader } from '../loader/YamlDefinitionLoader.js';

const definitionPath = resolve('data/indexers/definitions/therarbg.yaml');

describe('TheRARBG definition', () => {
	it('sends the cookie the search page asks for', async () => {
		const loader = new YamlDefinitionLoader(dirname(definitionPath));
		const result = await loader.loadOne(definitionPath);
		expect(result).not.toBeNull();
		const { definition } = result!;
		const templateEngine = new TemplateEngine();
		templateEngine.setConfigWithDefaults({}, definition.settings ?? []);
		const [request] = new RequestBuilder(
			definition,
			templateEngine,
			new FilterEngine()
		).buildSearchRequests({ searchType: 'basic', query: 'example' });

		expect(request.headers.Cookie).toBe('tgok=1');
		expect(definition.download?.headers).toEqual({});
	});
});

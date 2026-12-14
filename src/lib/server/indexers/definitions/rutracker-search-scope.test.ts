/**
 * A RuTracker search must be scoped to the forums its categories map to.
 *
 * The definition used to search every forum and filter by category afterwards,
 * but RuTracker returns the newest matches site-wide: searching a TV title
 * ("Озарк") returned 50 Ozark music and audiobook topics and no series at all,
 * so the TV filter dropped every row and automatic TV searches found nothing.
 * Scoping the request with `f[]=<forum id>` keeps the free text search inside
 * the categories the search type asked for; a basic text search has no
 * categories and must still search everywhere.
 */

import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createFilterEngine } from '../engine/FilterEngine';
import { createTemplateEngine } from '../engine/TemplateEngine';
import { YamlDefinitionLoader } from '../loader/YamlDefinitionLoader';
import { createRequestBuilder } from '../runtime/RequestBuilder';

const definitionsDir = resolve('data/indexers/definitions');

/** The URL is encoded as windows-1251 (the definition's encoding). */
function decodeCp1251(value: string): string {
	const bytes = Uint8Array.from(
		[...value.matchAll(/%([0-9A-Fa-f]{2})/g)].map((match) => Number.parseInt(match[1], 16))
	);
	return new TextDecoder('windows-1251').decode(bytes);
}

async function rutrackerRequest(query: string, criteria: Record<string, unknown>) {
	const loader = new YamlDefinitionLoader(definitionsDir);
	const loaded = await loader.loadOne(resolve(definitionsDir, 'rutracker.yaml'));
	if (!loaded) throw new Error('rutracker.yaml did not load');

	const builder = createRequestBuilder(
		loaded.definition,
		createTemplateEngine(),
		createFilterEngine()
	);
	const requests = builder.buildSearchRequests({ query, ...criteria } as never);
	expect(requests.length).toBeGreaterThan(0);

	const rawQuery = requests[0].url.slice(requests[0].url.indexOf('?') + 1);
	const params = new Map<string, string[]>();
	for (const part of rawQuery.split('&')) {
		const [key, value = ''] = part.split('=');
		const name = decodeURIComponent(key);
		params.set(name, [...(params.get(name) ?? []), value]);
	}

	return {
		raw: requests[0].url,
		// Every value is percent-escaped byte by byte for the definition's
		// windows-1251 encoding, digits included, so decode rather than compare.
		forums: (params.get('f[]') ?? []).map(decodeCp1251),
		keywords: decodeCp1251(params.get('nm')?.[0] ?? '')
	};
}

describe('RuTracker search request scope', () => {
	it('scopes a TV search to the TV forums', async () => {
		const request = await rutrackerRequest('Озарк', { searchType: 'tv', season: 4 });

		expect(request.keywords).toBe('Озарк');
		expect(request.forums.length).toBeGreaterThan(10);
		// 189 = Зарубежные сериалы (foreign series), 235 = Сериалы США и Канады
		// (US/Canada series), 9 = Русские сериалы (Russian series).
		expect(request.forums).toEqual(expect.arrayContaining(['189', '235', '9']));
		// 2270 is a music forum: a TV search must never reach it.
		expect(request.forums).not.toContain('2270');
	});

	it('does not scope a basic text search', async () => {
		const request = await rutrackerRequest('Озарк', { searchType: 'basic' });

		expect(request.keywords).toBe('Озарк');
		expect(request.forums).toEqual([]);
	});
});

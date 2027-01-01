/**
 * Prowlarr's view of the configured indexers: `indexer` and `indexerstatus`.
 *
 * Field sets follow IndexerResource and IndexerStatusResource in Prowlarr's
 * openapi.json. Credentials never leave: of the settings, only the seeding goals
 * are listed.
 */

import { getIndexerManager } from '#lib/server/indexers/IndexerManager.js';
import { NEWZNAB_CATEGORIES } from '#lib/server/indexers/schema/yamlDefinition.js';
import { getPersistentStatusTracker } from '#lib/server/indexers/status/index.js';
import type { NewznabCategory } from '#lib/server/indexers/newznab/types.js';
import type { IndexerCapabilities, IndexerConfig } from '#lib/server/indexers/types/index.js';
import { redactUrl } from '#lib/server/utils/urlSecurity.js';
import { getEntityIdForArrId, getOrAssignArrIds } from '../ArrIdMappingService.js';

export interface ExternalIndexer {
	/** The number a client knows it by. */
	arrId: number;
	config: IndexerConfig;
	capabilities: IndexerCapabilities | undefined;
	/** Standard category ids it can be searched in, with their names. */
	categories: Map<number, string>;
	/** Whether a search of a client may reach it. */
	enabled: boolean;
}

const STANDARD_NAMES = new Map(Object.values(NEWZNAB_CATEGORIES).map(({ id, name }) => [id, name]));
const OTHER = 8000;

export const parentOf = (category: number): number => Math.floor(category / 1000) * 1000;

/**
 * Whether a category was asked for: by its own number, or by that of its parent.
 * Ids from 100000 belong to one tracker and have no parent.
 */
export function isWanted(category: number, wanted: number[]): boolean {
	return wanted.includes(category) || (category < 10_000 && wanted.includes(parentOf(category)));
}

function flatten(categories: NewznabCategory[]): [number, string][] {
	return categories.flatMap(({ id, name, subCategories }) => [
		[Number(id), name] as [number, string],
		...flatten(subCategories ?? [])
	]);
}

/**
 * A definition lists its categories under standard ids or under those of the
 * tracker; the name tells which standard one is meant in the second case.
 */
export function categoriesOf(
	config: IndexerConfig,
	capabilities: IndexerCapabilities | undefined
): Map<number, string> {
	const listed = config.cachedCategories?.length
		? flatten(config.cachedCategories)
		: [...(capabilities?.categories ?? [])];
	const categories = new Map<number, string>();
	for (const [key, name] of listed) {
		const isStandardRange = key >= 1000 && key < 9000;
		const id = NEWZNAB_CATEGORIES[name]?.id ?? (isStandardRange ? key : OTHER);
		categories.set(id, STANDARD_NAMES.get(id) ?? name);
	}
	// The admin limited this indexer to some categories: no client gets past that.
	const restriction = config.additionalCategories ?? [];
	if (restriction.length > 0) {
		for (const id of categories.keys()) {
			if (!isWanted(id, restriction)) categories.delete(id);
		}
	}
	return new Map([...categories].sort(([a], [b]) => a - b));
}

/**
 * Every indexer a Prowlarr client can know. The internal streaming one is left
 * out: what it returns is no torrent and no NZB.
 */
export async function listExternalIndexers(): Promise<ExternalIndexer[]> {
	const manager = await getIndexerManager();
	const configs = (await manager.getIndexers()).filter(
		({ protocol, orphaned }) => protocol !== 'streaming' && !orphaned
	);
	const arrIds = await getOrAssignArrIds(
		'indexer',
		configs.map(({ id }) => id)
	);
	return configs.map((config) => {
		const capabilities = manager.getDefinitionCapabilities(config.definitionId);
		return {
			arrId: arrIds.get(config.id)!,
			config,
			capabilities,
			categories: categoriesOf(config, capabilities),
			// A program asks here, not a person: what is kept out of automatic searches
			// stays out of these too.
			enabled:
				config.enabled && (config.upstreamEnabled ?? true) && config.enableAutomaticSearch !== false
		};
	});
}

export async function findExternalIndexer(arrId: number): Promise<ExternalIndexer | undefined> {
	if (!Number.isSafeInteger(arrId) || !(await getEntityIdForArrId('indexer', arrId))) {
		return undefined;
	}
	return (await listExternalIndexers()).find((indexer) => indexer.arrId === arrId);
}

interface CategoryResource {
	id: number;
	name: string;
	subCategories: CategoryResource[];
}

/** The categories as a tree. A parent is there even when only a child was listed. */
export function categoryTree(categories: Map<number, string>): CategoryResource[] {
	const parents = new Map<number, CategoryResource>();
	for (const [id, name] of categories) {
		const parentId = parentOf(id);
		const parent = parents.get(parentId) ?? {
			id: parentId,
			name: STANDARD_NAMES.get(parentId) ?? name,
			subCategories: []
		};
		parents.set(parentId, parent);
		if (id !== parentId) parent.subCategories.push({ id, name, subCategories: [] });
	}
	return [...parents.values()];
}

export function toCategoryResource(id: number): CategoryResource {
	return { id, name: STANDARD_NAMES.get(id) ?? 'Other', subCategories: [] };
}

const PRIVACY = { public: 'public', 'semi-private': 'semiPrivate', private: 'private' } as const;

export async function toIndexerResource(indexer: ExternalIndexer) {
	const { config, capabilities, categories } = indexer;
	const manager = await getIndexerManager();
	const definition = manager.getUnifiedDefinition(config.definitionId);
	const implementation = definition?.name ?? config.definitionId;
	const ratio = Number(config.torrentSettings?.seedRatio ?? config.seedRatio ?? NaN);
	const seedTime = config.torrentSettings?.seedTime ?? config.seedTime;

	return {
		id: indexer.arrId,
		name: config.name,
		sortName: config.name.toLowerCase(),
		implementation,
		implementationName: implementation,
		definitionName: config.definitionId,
		description: definition?.description ?? '',
		language: definition?.language ?? 'en-US',
		configContract: '',
		infoLink: '',
		enable: indexer.enabled,
		redirect: false,
		supportsRss: false,
		supportsSearch: true,
		supportsRedirect: false,
		supportsPagination: false,
		appProfileId: 1,
		protocol: config.protocol,
		privacy: PRIVACY[definition?.type ?? 'private'],
		priority: config.priority,
		downloadClientId: 0,
		added: new Date(0).toISOString(),
		indexerUrls: [redactUrl(config.baseUrl)],
		legacyUrls: [],
		tags: [],
		fields:
			config.protocol === 'torrent'
				? [
						{
							name: 'torrentBaseSettings.seedRatio',
							value: Number.isFinite(ratio) ? ratio : null
						},
						{ name: 'torrentBaseSettings.seedTime', value: seedTime ?? null }
					]
				: [],
		capabilities: {
			limitsMax: capabilities?.limitMax ?? 100,
			limitsDefault: capabilities?.limitDefault ?? 100,
			categories: categoryTree(categories),
			supportsRawSearch: false,
			searchParams: ['q'],
			tvSearchParams: ['q', 'season', 'ep'],
			movieSearchParams: ['q'],
			musicSearchParams: ['q'],
			bookSearchParams: ['q']
		}
	};
}

/** Prowlarr only lists the indexers it is leaving alone after failures. */
export async function listIndexerStatuses() {
	const tracker = getPersistentStatusTracker();
	return (await listExternalIndexers()).flatMap(({ arrId, config }) => {
		if (!config.enabled || tracker.canUse(config.id)) return [];
		const { disabledUntil, lastFailure, disabledAt } = tracker.getStatusSync(config.id);
		if (!disabledUntil) return [];
		const since = (disabledAt ?? lastFailure ?? new Date()).toISOString();
		return [
			{
				id: arrId,
				indexerId: arrId,
				disabledTill: disabledUntil.toISOString(),
				mostRecentFailure: (lastFailure ?? disabledAt ?? new Date()).toISOString(),
				initialFailure: since
			}
		];
	});
}

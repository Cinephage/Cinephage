/**
 * The seeding limits a grab must carry, from every source that can declare one.
 *
 * Per field, the goal is:
 *   1. the per-indexer Seed Ratio / Seed Time the user set - an explicit value is
 *      the answer, in either direction;
 *   2. otherwise the highest of the definition's static declaration and the
 *      download client's own default.
 *
 * The value parsed off this release is the least the tracker accepts for this
 * specific grab: it raises that goal, and never lowers what the user chose.
 *
 * The user's value is deliberately not a floor under the definition. A tracker
 * that relaxes its rule leaves a stale number in the YAML and nothing can
 * discover that, so taking the maximum kept every later grab seeding the old
 * term with no way to correct it short of editing the file. A definition
 * declares a requirement; the indexer's own setting is where it is overridden.
 *
 * One owner for that composition. The grab path and the queue retry path both
 * re-add a torrent, and a retry that forgets the floor silently under-seeds a
 * private tracker; a second copy of this rule is how that drifts.
 */
import { declaredSeedLimits, maxSeedLimit } from '#lib/server/indexers/seedDefaults.js';
import { getIndexerManager } from '#lib/server/indexers/IndexerManager.js';

export interface SeedLimitInput {
	indexerId?: string | null;
	/** Hydrated download-client config; its global share limits are a source. */
	client: { seedRatioLimit?: string | number | null; seedTimeLimit?: number | null };
	/** Values the tracker declared for this specific release, when known. */
	release?: { minimumRatio?: number; minimumSeedTime?: number };
}

export interface SeedLimits {
	/** Decimal ratio, e.g. 1.0. */
	ratio?: number;
	/** Seed time in minutes, the unit both the settings and the client use. */
	timeMinutes?: number;
}

export async function resolveSeedLimits(input: SeedLimitInput): Promise<SeedLimits> {
	let indexerRatio: number | undefined;
	let indexerTime: number | undefined;
	let declaredRatio: number | undefined;
	let declaredTime: number | undefined;

	if (input.indexerId) {
		const manager = await getIndexerManager();
		const indexer = await manager.getIndexer(input.indexerId);
		if (indexer) {
			indexerRatio = indexer.seedRatio ? Number.parseFloat(indexer.seedRatio) : undefined;
			indexerTime = indexer.seedTime ?? undefined;

			const definition = manager.getDefinition(indexer.definitionId);
			if (definition) {
				const declared = declaredSeedLimits(definition);
				if (declared.ratio) declaredRatio = Number(declared.ratio);
				if (declared.seedTimeMinutes) declaredTime = declared.seedTimeMinutes;
			}
		}
	}

	const clientRatio =
		input.client.seedRatioLimit === null || input.client.seedRatioLimit === undefined
			? undefined
			: Number.parseFloat(String(input.client.seedRatioLimit));

	return {
		ratio: maxSeedLimit(
			input.release?.minimumRatio,
			usable(indexerRatio) ?? maxSeedLimit(declaredRatio, clientRatio)
		),
		timeMinutes: maxSeedLimit(
			input.release?.minimumSeedTime,
			usable(indexerTime) ?? maxSeedLimit(declaredTime, input.client.seedTimeLimit ?? undefined)
		)
	};
}

/** A limit only exists above zero; 0 and NaN mean "not stated". */
function usable(value: number | undefined): number | undefined {
	return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}

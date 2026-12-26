import type { PageServerLoad } from './$types';
import type { Resolution } from '#lib/server/scoring/types.js';
import { db } from '#lib/server/db/index.js';
import { scoringProfiles, customFormats } from '#lib/server/db/schema.js';
import {
	BANNED_SCORE,
	DEFAULT_PROFILES,
	DEFAULT_RESOLUTION_ORDER,
	ALL_FORMATS
} from '#lib/server/scoring/index.js';
import { newDefaultScores } from '#lib/server/quality/built-in-scores.js';
import { toNullableNumber } from '#lib/utils/number.js';
import { delayProfileService } from '#lib/server/monitoring/specifications/DelaySpecification.js';
import { getIndexerManager } from '#lib/server/indexers/IndexerManager.js';
import { musicProfileService } from '#lib/server/music/MusicProfileService.js';

// Built-in profile IDs - derived from DEFAULT_PROFILES for single source of truth
const BUILT_IN_PROFILE_IDS = DEFAULT_PROFILES.map((p) => p.id);

export const load: PageServerLoad = async ({ url }) => {
	// Get active tab from URL params (default to profiles)
	const activeTab = url.searchParams.get('tab') || 'profiles';

	// ===================
	// Load Profiles
	// ===================

	// Music profiles share this table but have their own section and editor;
	// keep them out of every video profile list.
	const dbProfiles = (await db.select().from(scoringProfiles)).filter(
		(p) => p.mediaKind !== 'music'
	);
	const customProfiles = dbProfiles.filter((p) => !BUILT_IN_PROFILE_IDS.includes(p.id));
	const builtInDbMap = new Map(
		dbProfiles.filter((p) => BUILT_IN_PROFILE_IDS.includes(p.id)).map((p) => [p.id, p])
	);

	const dbDefaultId = dbProfiles.find((p) => p.isDefault)?.id;

	// Map custom profiles from database
	const mappedCustomProfiles = customProfiles.map((p) => ({
		id: p.id,
		name: p.name,
		description: p.description ?? '',
		tags: p.tags ?? [],
		icon: 'Settings',
		color: 'text-base-content',
		category: 'custom' as const,
		upgradesAllowed: p.upgradesAllowed ?? true,
		preventDowngrades: p.preventDowngrades ?? false,
		minScore: p.minScore ?? 0,
		upgradeUntilScore: p.upgradeUntilScore ?? -1,
		minScoreIncrement: p.minScoreIncrement ?? 0,
		resolutionOrder: (p.resolutionOrder as Resolution[] | null) ?? DEFAULT_RESOLUTION_ORDER,
		formatScores: p.formatScores ?? {},
		requiredFormats: p.requiredFormats ?? [],
		allowedIndexerIds: p.allowedIndexerIds ?? null,
		movieMinSizeGb: toNullableNumber(p.movieMinSizeGb),
		movieMaxSizeGb: toNullableNumber(p.movieMaxSizeGb),
		episodeMinSizeMb: toNullableNumber(p.episodeMinSizeMb),
		episodeMaxSizeMb: toNullableNumber(p.episodeMaxSizeMb),
		isDefault: p.isDefault ?? false,
		isBuiltIn: false
	}));

	// Build built-in profiles from code + overrides from DB
	const builtInProfiles = DEFAULT_PROFILES.map((p) => {
		const dbProfile = builtInDbMap.get(p.id);

		return {
			...p,
			upgradesAllowed: dbProfile?.upgradesAllowed ?? p.upgradesAllowed,
			preventDowngrades: dbProfile?.preventDowngrades ?? p.preventDowngrades,
			minScore: dbProfile?.minScore ?? p.minScore,
			upgradeUntilScore: dbProfile?.upgradeUntilScore ?? p.upgradeUntilScore,
			minScoreIncrement: dbProfile?.minScoreIncrement ?? p.minScoreIncrement,
			formatScores: dbProfile?.formatScores ?? p.formatScores ?? {},
			requiredFormats: dbProfile?.requiredFormats ?? [],
			allowedIndexerIds: dbProfile?.allowedIndexerIds ?? null,
			movieMinSizeGb: toNullableNumber(dbProfile?.movieMinSizeGb),
			movieMaxSizeGb: toNullableNumber(dbProfile?.movieMaxSizeGb),
			episodeMinSizeMb: toNullableNumber(dbProfile?.episodeMinSizeMb),
			episodeMaxSizeMb: toNullableNumber(dbProfile?.episodeMaxSizeMb),
			isBuiltIn: true,
			isDefault: dbDefaultId === p.id || (!dbDefaultId && p.id === 'balanced')
		};
	});

	// Scores an app update brought, which wait for the admin's answer
	const formatNames = new Map(ALL_FORMATS.map((f) => [f.id, f.name]));
	const newScores = DEFAULT_PROFILES.flatMap((p) => {
		const stored = builtInDbMap.get(p.id)?.formatScores;
		if (!stored) return [];
		const scores = Object.entries(newDefaultScores(p.formatScores, stored)).map(([id, score]) => ({
			id,
			name: formatNames.get(id) ?? id,
			score,
			isBanned: score <= BANNED_SCORE
		}));
		return scores.length > 0 ? [{ profileId: p.id, profileName: p.name, scores }] : [];
	});

	// Combine: built-in first, then custom
	const allProfiles = [...builtInProfiles, ...mappedCustomProfiles];

	// Determine the actual default profile ID
	const defaultProfileId = dbDefaultId ?? 'balanced';

	// ===================
	// Load Formats
	// ===================

	// Get custom formats from database
	const dbFormats = await db.select().from(customFormats);

	// Map database formats
	const customFormatsList = dbFormats.map((f) => ({
		id: f.id,
		name: f.name,
		description: f.description ?? undefined,
		category: f.category,
		tags: f.tags ?? [],
		conditions: f.conditions ?? [],
		enabled: f.enabled ?? true,
		isBuiltIn: false,
		createdAt: f.createdAt,
		updatedAt: f.updatedAt
	}));

	// Map built-in formats with explicit typing
	const builtInFormats = ALL_FORMATS.map((f) => ({
		id: f.id,
		name: f.name,
		description: f.description as string | undefined,
		category: f.category,
		tags: f.tags,
		conditions: f.conditions,
		enabled: true as const,
		isBuiltIn: true as const
	}));

	// Combine formats
	const allFormats = [...builtInFormats, ...customFormatsList];

	const delayProfiles = await delayProfileService.getProfiles();

	// Indexers for the per-profile allowlist picker. Only identity fields are
	// needed; settings/credentials stay server-side.
	const indexerManager = await getIndexerManager();
	const indexerList = (await indexerManager.getIndexers()).map((i) => ({
		id: i.id,
		name: i.name,
		protocol: i.protocol,
		enabled: i.enabled
	}));

	return {
		activeTab,
		// Profiles data
		profiles: allProfiles,
		defaultProfileId,
		newScores,
		// Music profiles live on their own tab; same page, same assignment idea.
		musicProfiles: musicProfileService.list(),
		musicDefaultId: musicProfileService.getDefault()?.id ?? null,
		// Indexer picker data
		indexers: indexerList,
		// Formats data
		formats: allFormats,
		formatCounts: {
			total: allFormats.length,
			builtIn: builtInFormats.length,
			custom: customFormatsList.length
		},
		// Delay profiles
		delayProfiles
	};
};

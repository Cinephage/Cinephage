/**
 * Translates a quality profile of Radarr or Sonarr.
 *
 * There, a list ranks the qualities and the scores of the custom formats only
 * decide between equals. Here everything is points. So each step of the list is
 * made worth more than the highest score a format gives, which keeps the order.
 */

import { getProfile } from '#lib/server/scoring/index.js';
import { BANNED_SCORE, type Resolution, type Source } from '#lib/server/scoring/types.js';
import type { ArrProfile, ArrProfileItem } from './ArrClient.js';
import { toQuality } from './qualities.js';

/** The apps' own guides use this score for "never". */
const ARR_NEVER = -10_000;
const SMALLEST_STEP = 50;
/** What is always refused, whatever the profile: samples, fakes, full discs... */
const ALWAYS_BANNED = Object.entries(getProfile('quality')?.formatScores ?? {})
	.filter(([, score]) => score <= BANNED_SCORE)
	.map(([id]) => id);

const RESOLUTIONS: Resolution[] = ['2160p', '1080p', '720p', '480p'];
/** The sources with a format of their own that only depends on the source. */
const SOURCES: Source[] = ['remux', 'bluray', 'webdl', 'webrip', 'hdtv', 'dvd'];
const BANNED_BY_SOURCE: Partial<Record<Source, string>> = {
	cam: 'banned-cam',
	telesync: 'banned-telesync',
	telecine: 'banned-telecine',
	screener: 'banned-screener'
};

export interface ConvertedProfile {
	name: string;
	upgradesAllowed: boolean;
	minScore: number;
	upgradeUntilScore: number;
	minScoreIncrement: number;
	formatScores: Record<string, number>;
}

interface Step {
	resolution: Resolution;
	source: Source;
	/** The higher the better; the qualities of a group share theirs. */
	rank: number;
	ids: number[];
}

/** The allowed qualities, with their place in the list. */
function readSteps(items: ArrProfileItem[]): Step[] {
	return items.flatMap((item, rank) => {
		if (!item.allowed) return [];
		const members = item.quality ? [item.quality] : (item.items ?? []).map((sub) => sub.quality!);
		return members.flatMap((quality) => {
			const translated = toQuality(quality);
			return translated
				? [{ ...translated, rank, ids: [quality.id, ...(item.id ? [item.id] : [])] }]
				: [];
		});
	});
}

/** 1 for the lowest value, and the same place for equal ones. */
function rankOf<K>(values: Map<K, number>): Map<K, number> {
	const order = [...new Set(values.values())].sort((a, b) => a - b);
	return new Map([...values].map(([key, value]) => [key, order.indexOf(value) + 1]));
}

/**
 * How the sources rank among themselves: their mean place within each resolution
 * the list has them in.
 */
function rankSources(steps: Step[]): Map<Source, number> {
	const places = new Map<Source, number[]>();
	for (const group of Object.values(Object.groupBy(steps, ({ resolution }) => resolution))) {
		const local = rankOf(new Map(group!.map((step) => [step, step.rank])));
		for (const [{ source }, place] of local) {
			places.set(source, [...(places.get(source) ?? []), place]);
		}
	}
	return rankOf(
		new Map(
			[...places].map(([source, list]) => [
				source,
				list.reduce((total, place) => total + place, 0) / list.length
			])
		)
	);
}

export function convertProfile(
	profile: ArrProfile,
	/** The formats that came along, by the number the app gives them. */
	formatIds: Map<number, string>
): ConvertedProfile {
	const steps = readSteps(profile.items);
	const scores = profile.formatItems.flatMap(({ format, score }) => {
		const id = formatIds.get(format);
		return id && score !== 0 ? [{ id, score }] : [];
	});

	const highest = Math.max(
		0,
		...scores.filter(({ score }) => score > ARR_NEVER).map(({ score }) => Math.abs(score))
	);
	const sourceRanks = rankSources(steps);
	const sourceStep = Math.max(SMALLEST_STEP, Math.ceil(highest / SMALLEST_STEP) * SMALLEST_STEP);
	const resolutionStep = sourceStep * (Math.max(0, ...sourceRanks.values()) + 1);

	const best = new Map<Resolution, number>();
	for (const { resolution, rank } of steps) {
		best.set(resolution, Math.max(rank, best.get(resolution) ?? 0));
	}
	const resolutionRanks = rankOf(best);

	const formatScores: Record<string, number> = {};
	for (const id of ALWAYS_BANNED) formatScores[id] = BANNED_SCORE;
	for (const [source, id] of Object.entries(BANNED_BY_SOURCE)) {
		if (sourceRanks.has(source as Source)) delete formatScores[id];
	}
	for (const resolution of RESOLUTIONS) {
		const rank = resolutionRanks.get(resolution);
		formatScores[`resolution-${resolution}`] = rank ? rank * resolutionStep : BANNED_SCORE;
	}
	for (const source of SOURCES) {
		const rank = sourceRanks.get(source);
		formatScores[`source-${source}`] = rank ? rank * sourceStep : BANNED_SCORE;
	}
	// Neither app tells an HDRip from a WEBRip.
	formatScores['source-hdrip'] = formatScores['source-webrip'];
	// A DVD rip rarely names its resolution.
	if (steps.some(({ resolution }) => resolution === '480p')) {
		formatScores['resolution-unknown'] = formatScores['resolution-480p'];
	}
	for (const { id, score } of scores) formatScores[id] = score <= ARR_NEVER ? BANNED_SCORE : score;

	const points = (step: Step) =>
		(resolutionRanks.get(step.resolution) ?? 0) * resolutionStep +
		(sourceRanks.get(step.source) ?? 0) * sourceStep;
	const worst = steps.length > 0 ? Math.min(...steps.map(points)) : 0;
	const cutoff = steps.filter(({ ids }) => ids.includes(profile.cutoff)).map(points);

	return {
		name: profile.name.trim(),
		upgradesAllowed: profile.upgradeAllowed,
		minScore: worst + (profile.minFormatScore ?? 0),
		upgradeUntilScore:
			cutoff.length > 0 ? Math.max(...cutoff) + (profile.cutoffFormatScore ?? 0) : -1,
		minScoreIncrement: Math.max(0, profile.minUpgradeFormatScore ?? 0),
		formatScores
	};
}

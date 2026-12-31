import { RELEASE } from '#lib/config/constants.js';
import { RELEASE_TYPE } from '#lib/utils/releaseTypes.js';
import { getSmartReleaseLine, type ReleaseLineKey } from '#lib/utils/smartReleaseLine.js';
import { splitIdList } from './ops.js';

/**
 * The Discover "release status" filter: the status a movie card shows on
 * hover, as something to filter by.
 *
 * TMDB has no such field, so it works in two steps. `releaseStatusQuery` asks
 * TMDB for a superset (release types within a date window) and
 * `matchesReleaseStatus` keeps the rows whose card shows a selected status.
 * The second step uses the card's own classifier, so the two cannot disagree.
 */
export const RELEASE_STATUSES = [
	{ id: 'digital', labelKey: 'common_availableDigital' },
	{ id: 'streaming', labelKey: 'common_availableStreaming' },
	{ id: 'physical', labelKey: 'common_availablePhysical' },
	{ id: 'theaters', labelKey: 'common_inTheaters' },
	{ id: 'released', labelKey: 'common_released' },
	{ id: 'upcoming', labelKey: 'common_comingSoon' }
] as const;

export type ReleaseStatus = (typeof RELEASE_STATUSES)[number]['id'];

const STATUS_BY_LINE: Record<ReleaseLineKey, ReleaseStatus | null> = {
	availableDigital: 'digital',
	availableStreaming: 'streaming',
	availablePhysical: 'physical',
	inTheaters: 'theaters',
	released: 'released',
	comingToTheaters: 'upcoming',
	digitalInDays: 'upcoming',
	physicalInDays: 'upcoming',
	streamingInDays: 'upcoming',
	announced: null
};

const THEATRICAL = [RELEASE_TYPE.THEATRICAL_LIMITED, RELEASE_TYPE.THEATRICAL];
const HOME = [RELEASE_TYPE.DIGITAL, RELEASE_TYPE.PHYSICAL, RELEASE_TYPE.TV];

/** Selected statuses from the URL value; anything unknown is ignored. */
export function parseReleaseStatuses(raw: string | null | undefined): ReleaseStatus[] {
	const ids = new Set(splitIdList(raw ?? null));
	return RELEASE_STATUSES.map((status) => status.id).filter((id) => ids.has(id));
}

function isoDay(now: Date, offsetDays: number): string {
	const day = new Date(now);
	day.setUTCDate(day.getUTCDate() + offsetDays);
	return day.toISOString().slice(0, 10);
}

interface StatusWindow {
	types: readonly number[];
	from?: string;
	to?: string;
}

function windowFor(status: ReleaseStatus, now: Date): StatusWindow {
	const today = isoDay(now, 0);
	const theatricalCutoff = isoDay(now, -RELEASE.THEATRICAL_ONLY_TO_RELEASED_DAYS);
	switch (status) {
		case 'digital':
			return { types: [RELEASE_TYPE.DIGITAL], to: today };
		case 'streaming':
			return { types: [RELEASE_TYPE.TV], to: today };
		case 'physical':
			return { types: [RELEASE_TYPE.PHYSICAL], to: today };
		case 'theaters':
			return { types: THEATRICAL, from: theatricalCutoff, to: today };
		case 'released':
			return { types: THEATRICAL, to: theatricalCutoff };
		case 'upcoming':
			return { types: [...THEATRICAL, ...HOME], from: today };
	}
}

/**
 * TMDB discover parameters covering every selected status. TMDB takes one date
 * window per query, so several statuses share the widest one; a side that any
 * of them leaves open stays open.
 */
export function releaseStatusQuery(
	statuses: readonly ReleaseStatus[],
	now: Date = new Date()
): Record<string, string> {
	if (statuses.length === 0) return {};
	const windows = statuses.map((status) => windowFor(status, now));
	const types = [...new Set(windows.flatMap((window) => window.types))].sort((a, b) => a - b);
	const query: Record<string, string> = { with_release_type: types.join('|') };

	const from = windows.map((window) => window.from);
	if (from.every((date) => date !== undefined)) query['release_date.gte'] = from.sort()[0];
	const to = windows.map((window) => window.to);
	if (to.every((date) => date !== undefined)) query['release_date.lte'] = to.sort().at(-1)!;
	return query;
}

/** Whether a row, already enriched with release dates, shows a selected status. */
export function matchesReleaseStatus(
	item: object,
	statuses: readonly ReleaseStatus[],
	now: Date = new Date()
): boolean {
	if (statuses.length === 0) return true;
	const row = item as Record<string, string | null | undefined>;
	const line = getSmartReleaseLine(
		{
			releaseDate: row.releaseDate ?? row.release_date,
			digitalReleaseDate: row.digitalReleaseDate,
			physicalReleaseDate: row.physicalReleaseDate,
			tvReleaseDate: row.tvReleaseDate
		},
		now
	);
	const status = line && STATUS_BY_LINE[line.key];
	return status !== null && statuses.includes(status);
}

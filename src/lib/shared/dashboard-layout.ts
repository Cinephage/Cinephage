import { z } from 'zod';

/**
 * How a user arranged the home page: an ordered list of cards, each pinned or
 * hidden, with a width.
 *
 * - `full` spans the page and closes the two columns above it
 * - `main` and `half` go in the wide left column, two halves in a row side by side
 * - `side` goes in the narrow right column
 */
export const DASHBOARD_CARD_IDS = [
	'latest',
	'attention',
	'downloads',
	'inventory',
	'recentMovies',
	'recentSeries',
	'recentMusic',
	'missingEpisodes',
	'missingAlbums',
	'comingUp',
	'recentHistory'
] as const;

export const DASHBOARD_CARD_WIDTHS = ['full', 'main', 'half', 'side'] as const;

export type DashboardCardId = (typeof DASHBOARD_CARD_IDS)[number];
export type DashboardCardWidth = (typeof DASHBOARD_CARD_WIDTHS)[number];

export interface DashboardCard {
	id: DashboardCardId;
	width: DashboardCardWidth;
	pinned: boolean;
}

/** Empty: the user never changed it, so a later default reaches them. */
export const dashboardLayoutSchema = z
	.array(
		z.object({
			// Not the enum: a card removed in a later version must not void the whole layout.
			id: z.string().max(50),
			width: z.enum(DASHBOARD_CARD_WIDTHS),
			pinned: z.boolean()
		})
	)
	.max(50)
	.default([]);

const DEFAULT_WIDTHS: Record<DashboardCardId, DashboardCardWidth> = {
	latest: 'full',
	attention: 'main',
	downloads: 'side',
	inventory: 'full',
	recentMovies: 'main',
	recentSeries: 'main',
	recentMusic: 'main',
	missingEpisodes: 'half',
	missingAlbums: 'half',
	comingUp: 'side',
	recentHistory: 'side'
};

export function defaultDashboardLayout(): DashboardCard[] {
	return DASHBOARD_CARD_IDS.map((id) => ({ id, width: DEFAULT_WIDTHS[id], pinned: true }));
}

/** The saved layout, without unknown cards and with the cards it does not know yet at the end. */
export function resolveDashboardLayout(
	saved: z.infer<typeof dashboardLayoutSchema>
): DashboardCard[] {
	const defaults = new Map(defaultDashboardLayout().map((card) => [card.id as string, card]));
	const cards: DashboardCard[] = [];
	for (const { id, width, pinned } of saved) {
		const known = defaults.get(id);
		if (!known) continue;
		defaults.delete(id);
		cards.push({ id: known.id, width, pinned });
	}
	return [...cards, ...defaults.values()];
}

export interface DashboardBlock {
	full: DashboardCard | null;
	main: { card: DashboardCard; half: boolean }[];
	side: DashboardCard[];
}

/** The rows of the page: a full-width card alone, or a pair of columns between two of them. */
export function dashboardBlocks(cards: DashboardCard[]): DashboardBlock[] {
	const blocks: DashboardBlock[] = [];
	let columns: DashboardBlock | null = null;
	for (const card of cards) {
		if (card.width === 'full') {
			blocks.push({ full: card, main: [], side: [] });
			columns = null;
			continue;
		}
		if (!columns) {
			columns = { full: null, main: [], side: [] };
			blocks.push(columns);
		}
		if (card.width === 'side') columns.side.push(card);
		else columns.main.push({ card, half: card.width === 'half' });
	}
	// A half without a neighbour takes the whole row instead of leaving a hole.
	for (const { main } of blocks) {
		for (let i = 0; i < main.length; i++) {
			if (!main[i].half) continue;
			if (main[i + 1]?.half) i++;
			else main[i].half = false;
		}
	}
	return blocks;
}

const column = (card: DashboardCard) => (card.width === 'half' ? 'main' : card.width);

/** Two cards one of which passes the other on screen when their order changes. */
const shareColumn = (a: DashboardCard, b: DashboardCard) =>
	a.width === 'full' || b.width === 'full' || column(a) === column(b);

/** Where `id` lands one step up or down on screen, or -1 when it is already at the end. */
function shiftTarget(cards: DashboardCard[], id: DashboardCardId, step: 1 | -1): number {
	const from = cards.findIndex((card) => card.id === id);
	if (from < 0) return -1;
	for (let i = from + step; i >= 0 && i < cards.length; i += step) {
		// Order between the two columns, or with a hidden card, shows nowhere.
		if (cards[i].pinned && shareColumn(cards[from], cards[i])) return i;
	}
	return -1;
}

export function canShiftCard(cards: DashboardCard[], id: DashboardCardId, step: 1 | -1): boolean {
	return shiftTarget(cards, id, step) >= 0;
}

export function shiftCard(
	cards: DashboardCard[],
	id: DashboardCardId,
	step: 1 | -1
): DashboardCard[] {
	const to = shiftTarget(cards, id, step);
	if (to < 0) return cards;
	const from = cards.findIndex((card) => card.id === id);
	const next = [...cards];
	const [card] = next.splice(from, 1);
	next.splice(to, 0, card);
	return next;
}

/** Drops `id` just before or after `targetId`, in the column of that card. */
export function dropCard(
	cards: DashboardCard[],
	id: DashboardCardId,
	targetId: DashboardCardId,
	after: boolean
): DashboardCard[] {
	const card = cards.find((entry) => entry.id === id);
	const target = cards.find((entry) => entry.id === targetId);
	if (!card || !target || card === target) return cards;
	const width = shareColumn(card, target) ? card.width : target.width;
	const next = cards.filter((entry) => entry !== card);
	next.splice(next.indexOf(target) + (after ? 1 : 0), 0, { ...card, width });
	return next;
}

import { describe, expect, it } from 'vitest';
import {
	canShiftCard,
	dashboardBlocks,
	dashboardLayoutSchema,
	defaultDashboardLayout,
	dropCard,
	resolveDashboardLayout,
	shiftCard,
	type DashboardCard
} from './dashboard-layout.js';

const ids = (cards: DashboardCard[]) => cards.map((card) => card.id);
const pick = (...wanted: string[]) =>
	defaultDashboardLayout().filter((card) => wanted.includes(card.id));

describe('resolveDashboardLayout', () => {
	it('gives the default layout to a user who never changed it', () => {
		expect(resolveDashboardLayout(dashboardLayoutSchema.parse(undefined))).toEqual(
			defaultDashboardLayout()
		);
	});

	it('keeps the saved order, drops unknown and repeated cards, and adds the new ones', () => {
		const cards = resolveDashboardLayout([
			{ id: 'comingUp', width: 'main', pinned: true },
			{ id: 'removedCard', width: 'full', pinned: true },
			{ id: 'attention', width: 'full', pinned: false },
			{ id: 'comingUp', width: 'side', pinned: false }
		]);

		expect(cards.slice(0, 2)).toEqual([
			{ id: 'comingUp', width: 'main', pinned: true },
			{ id: 'attention', width: 'full', pinned: false }
		]);
		expect(new Set(ids(cards)).size).toBe(defaultDashboardLayout().length);
		expect(cards).toHaveLength(defaultDashboardLayout().length);
	});
});

describe('dashboardBlocks', () => {
	it('splits the default page around its full-width card', () => {
		const [latest, top, inventory, bottom] = dashboardBlocks(defaultDashboardLayout());

		expect(latest.full?.id).toBe('latest');
		expect(top.main.map(({ card }) => card.id)).toEqual(['attention']);
		expect(ids(top.side)).toEqual(['downloads']);
		expect(inventory.full?.id).toBe('inventory');
		expect(bottom.main.at(-1)).toMatchObject({ card: { id: 'missingAlbums' }, half: true });
		expect(ids(bottom.side)).toEqual(['comingUp', 'recentHistory']);
	});

	it('lets a half without a neighbour take the whole row', () => {
		const [block] = dashboardBlocks(pick('recentMusic', 'missingAlbums'));
		expect(block.main.map(({ half }) => half)).toEqual([false, false]);
	});
});

describe('shiftCard', () => {
	it('skips the cards of the other column and the hidden ones', () => {
		const cards = pick('recentMovies', 'recentSeries', 'comingUp', 'recentHistory');
		const hidden = cards.map((card) =>
			card.id === 'recentSeries' ? { ...card, pinned: false } : card
		);

		expect(canShiftCard(hidden, 'recentMovies', 1)).toBe(false);
		expect(canShiftCard(hidden, 'comingUp', -1)).toBe(false);
		expect(ids(shiftCard(cards, 'recentHistory', -1))).toEqual([
			'recentMovies',
			'recentSeries',
			'recentHistory',
			'comingUp'
		]);
	});

	it('carries a card over a full-width one', () => {
		const cards = pick('attention', 'inventory', 'recentMovies');
		expect(ids(shiftCard(cards, 'recentMovies', -1))).toEqual([
			'attention',
			'recentMovies',
			'inventory'
		]);
	});
});

describe('dropCard', () => {
	it('takes the width of the column it is dropped in', () => {
		const cards = dropCard(defaultDashboardLayout(), 'comingUp', 'recentMovies', false);
		const at = cards.findIndex((card) => card.id === 'comingUp');

		expect(cards[at]).toMatchObject({ width: 'main' });
		expect(cards[at + 1].id).toBe('recentMovies');
	});

	it('keeps its own width in the same column, and does nothing on itself', () => {
		const cards = defaultDashboardLayout();
		expect(dropCard(cards, 'attention', 'attention', true)).toBe(cards);
		expect(
			dropCard(cards, 'missingAlbums', 'recentMovies', true).find(
				(card) => card.id === 'missingAlbums'
			)?.width
		).toBe('half');
	});
});

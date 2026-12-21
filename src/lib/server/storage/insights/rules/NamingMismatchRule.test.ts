import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { RenamePreviewItem, RenamePreviewResult } from '#lib/library/naming/types.js';

vi.mock('#lib/server/db/index.js', () => ({ db: {} }));

const preview = vi.hoisted(() => ({
	previewAllMovies: vi.fn(),
	previewAllEpisodes: vi.fn()
}));
vi.mock('#lib/server/library/naming/RenamePreviewService.js', () => ({
	RenamePreviewService: class {
		previewAllMovies = preview.previewAllMovies;
		previewAllEpisodes = preview.previewAllEpisodes;
	}
}));

import {
	NAMING_MISMATCH_MAX_ITEMS,
	NamingMismatchRule,
	type NamingMismatchItem
} from './NamingMismatchRule.js';
import { namingMismatchResolver } from '../items/naming-mismatch.js';
import type { RuleContext } from '../types.js';
import type { StorageInsightRecord } from '#lib/server/db/schema.js';

const ctx = { db: {} as RuleContext['db'], now: '2026-12-21T00:00:00.000Z' };

function item(overrides: Partial<RenamePreviewItem>): RenamePreviewItem {
	return {
		fileId: 'f',
		mediaType: 'movie',
		mediaId: 'm',
		mediaTitle: 'Title',
		currentParentPath: '/movies',
		currentRelativePath: 'old.mkv',
		currentFullPath: '/movies/old.mkv',
		newParentPath: '/movies',
		newRelativePath: 'new.mkv',
		newFullPath: '/movies/new.mkv',
		status: 'will_change',
		...overrides
	};
}

function result(partial: Partial<RenamePreviewResult>): RenamePreviewResult {
	return {
		willChange: [],
		alreadyCorrect: [],
		collisions: [],
		errors: [],
		totalFiles: 0,
		totalWillChange: 0,
		totalAlreadyCorrect: 0,
		totalCollisions: 0,
		totalErrors: 0,
		...partial
	};
}

describe('NamingMismatchRule', () => {
	const rule = new NamingMismatchRule();

	beforeEach(() => {
		preview.previewAllMovies.mockReset().mockResolvedValue(result({}));
		preview.previewAllEpisodes.mockReset().mockResolvedValue(result({}));
	});

	it('returns nothing when every file already matches the format', async () => {
		preview.previewAllMovies.mockResolvedValue(
			result({ alreadyCorrect: [item({ status: 'already_correct' })] })
		);
		expect(await rule.evaluate(ctx)).toEqual([]);
	});

	it('reports files a rename would touch, once each, and ignores errors', async () => {
		const colliding = item({ fileId: 'f-2', status: 'collision' });
		preview.previewAllMovies.mockResolvedValue(
			result({
				willChange: [item({ fileId: 'f-1', mediaId: 'm-1' }), colliding],
				collisions: [colliding],
				errors: [item({ fileId: 'f-err', status: 'error' })]
			})
		);
		preview.previewAllEpisodes.mockResolvedValue(
			result({
				willChange: [
					item({
						fileId: 'f-3',
						mediaType: 'episode',
						mediaId: 's-1',
						mediaTitle: 'Show',
						currentFullPath: '/tv/Show/ep.mkv',
						newFullPath: '/tv/Show/Season 01/Show - S01E01.mkv'
					})
				]
			})
		);

		const [finding] = await rule.evaluate(ctx);
		const items = (finding.details as { items: NamingMismatchItem[] }).items;

		expect(finding.itemCount).toBe(3);
		expect(finding.summary).toContain('2 movie files and 1 episode file do not match');
		expect(items.map((i) => i.fileId)).toEqual(['f-1', 'f-2', 'f-3']);
		expect(items[2]).toEqual({
			fileId: 'f-3',
			mediaType: 'episode',
			mediaId: 's-1',
			title: 'Show',
			currentPath: '/tv/Show/ep.mkv',
			expectedPath: '/tv/Show/Season 01/Show - S01E01.mkv'
		});
	});

	it('caps the stored list but keeps the exact count', async () => {
		const many = Array.from({ length: NAMING_MISMATCH_MAX_ITEMS + 5 }, (_, i) =>
			item({ fileId: `f-${i}` })
		);
		preview.previewAllMovies.mockResolvedValue(result({ willChange: many }));

		const [finding] = await rule.evaluate(ctx);

		expect(finding.itemCount).toBe(NAMING_MISMATCH_MAX_ITEMS + 5);
		expect((finding.details as { items: unknown[] }).items).toHaveLength(NAMING_MISMATCH_MAX_ITEMS);
		expect((finding.details as { truncated: boolean }).truncated).toBe(true);
	});
});

describe('namingMismatchResolver', () => {
	it('shows the current path and links to the owning movie or series', async () => {
		const items: NamingMismatchItem[] = [
			{
				fileId: 'f-1',
				mediaType: 'episode',
				mediaId: 's-1',
				title: 'Show',
				currentPath: '/tv/old.mkv',
				expectedPath: '/tv/new.mkv'
			}
		];
		const resolved = await namingMismatchResolver({
			db: {} as RuleContext['db'],
			insight: { detailsJson: JSON.stringify({ items }) } as StorageInsightRecord,
			page: 1,
			limit: 10
		});

		expect(resolved.items[0]).toMatchObject({
			kind: 'file',
			subtitle: '/tv/old.mkv',
			href: '/library/tv/s-1',
			meta: { expectedPath: '/tv/new.mkv' }
		});
	});
});

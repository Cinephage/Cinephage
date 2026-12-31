// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/svelte';
import { getMovieRenamePreview } from '#lib/api/settings.js';
import RenamePreviewModal from './RenamePreviewModal.svelte';

vi.mock('#lib/api/settings.js', () => ({
	getMovieRenamePreview: vi.fn(),
	getSeriesRenamePreview: vi.fn(),
	getAlbumRenamePreview: vi.fn(),
	getArtistRenamePreview: vi.fn(),
	executeRename: vi.fn()
}));

const preview = {
	willChange: [],
	alreadyCorrect: [],
	collisions: [],
	errors: [
		{
			fileId: 'f1',
			mediaType: 'movie' as const,
			mediaId: 'm1',
			mediaTitle: 'Gundam',
			status: 'error' as const,
			currentParentPath: 'Gundam (1991)',
			currentRelativePath: 'gundam.mkv',
			currentFullPath: '/movies/Gundam (1991)/gundam.mkv',
			newParentPath: 'Gundam (1991)',
			newRelativePath: 'gundam.mkv',
			newFullPath: '/movies/Gundam (1991)/gundam.mkv',
			error: 'Cannot rename files in read-only folder'
		}
	],
	totalFiles: 1,
	totalWillChange: 0,
	totalAlreadyCorrect: 0,
	totalCollisions: 0,
	totalErrors: 1
};

afterEach(cleanup);

describe('RenamePreviewModal', () => {
	it('lists the errors when no file needs renaming', async () => {
		vi.mocked(getMovieRenamePreview).mockResolvedValue({ success: true, ...preview });

		render(RenamePreviewModal, {
			props: {
				open: true,
				mediaType: 'movie',
				mediaId: 'm1',
				mediaTitle: 'Gundam',
				onClose: () => {},
				onRenamed: () => {}
			}
		});

		expect(await screen.findByText('Cannot rename files in read-only folder')).toBeTruthy();
		expect(screen.getByText('Gundam (1991)/gundam.mkv')).toBeTruthy();
		expect(screen.queryByText(/all file names are correct/i)).toBeNull();
	});
});

// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import type { SetupFolderSuggestion } from '#lib/setup/types.js';

const createSetupFolders = vi.hoisted(() => vi.fn());
vi.mock('#lib/api/setup.js', () => ({ createSetupFolders }));
vi.mock('#lib/components/library/index.js', async () => ({
	FolderBrowser: (await import('./SetupStepHeader.svelte')).default
}));

const { default: SetupFoldersStep } = await import('./SetupFoldersStep.svelte');

const suggestions: SetupFolderSuggestion[] = [
	{
		kind: 'movies',
		path: '/data/media/movies',
		exists: false,
		recommended: true,
		configured: false
	},
	{ kind: 'music', path: '/data/media/music', exists: false, recommended: false, configured: false }
];

describe('SetupFoldersStep', () => {
	beforeEach(() => createSetupFolders.mockReset());
	afterEach(() => cleanup());

	const show = (overrides: Partial<SetupFolderSuggestion> = {}) => {
		const onNext = vi.fn();
		const onChanged = vi.fn(async () => {});
		render(SetupFoldersStep, {
			suggestions: suggestions.map((entry) => ({ ...entry, ...overrides })),
			onNext,
			onChanged
		});
		return { onNext, onChanged };
	};

	it('creates what is ticked and goes on by itself', async () => {
		createSetupFolders.mockResolvedValue([
			{ kind: 'movies', path: '/data/media/movies', success: true }
		]);
		const { onNext, onChanged } = show();
		await fireEvent.click(screen.getByRole('button', { name: 'Use these folders' }));

		await waitFor(() => expect(onNext).toHaveBeenCalledOnce());
		expect(createSetupFolders).toHaveBeenCalledWith([
			{ kind: 'movies', path: '/data/media/movies' }
		]);
		expect(onChanged).toHaveBeenCalledOnce();
	});

	it('stays and explains when a folder fails', async () => {
		createSetupFolders.mockResolvedValue([
			{ kind: 'movies', path: '/x', success: false, error: 'not-writable', detail: 'EACCES' }
		]);
		const { onNext } = show();
		await fireEvent.click(screen.getByRole('button', { name: 'Use these folders' }));

		expect((await screen.findByRole('alert')).textContent).toContain('EACCES');
		expect(onNext).not.toHaveBeenCalled();
	});

	it('asks for at least one folder', async () => {
		show({ recommended: false });
		await fireEvent.click(screen.getByRole('button', { name: 'Use these folders' }));
		expect(await screen.findByRole('alert')).toBeTruthy();
		expect(createSetupFolders).not.toHaveBeenCalled();
	});
});

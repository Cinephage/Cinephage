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
			{ kind: 'movies', path: '/data/media/movies', monitorFound: true }
		]);
		expect(onChanged).toHaveBeenCalledOnce();
	});

	const question = () => screen.queryByRole('checkbox', { name: /^Monitor the films/ });
	const save = () => fireEvent.click(screen.getByRole('button', { name: 'Use these folders' }));

	it('asks about monitoring only when films or series may already be there', async () => {
		show();
		expect(question()).toBeNull();
		await fireEvent.input(screen.getByLabelText('Folder for Films'), {
			target: { value: '/mnt/films' }
		});
		expect(question()).toBeTruthy();
	});

	it('does not ask for music, which has no such setting', () => {
		render(SetupFoldersStep, {
			suggestions: [{ ...suggestions[1], exists: true, recommended: true }],
			onNext: vi.fn(),
			onChanged: vi.fn(async () => {})
		});
		expect(question()).toBeNull();
	});

	it('sends the answer for the folders it is about', async () => {
		createSetupFolders.mockResolvedValue([]);
		const base = { recommended: true, configured: false };
		render(SetupFoldersStep, {
			suggestions: [
				{ ...base, kind: 'movies', path: '/m/movies', exists: true },
				{ ...base, kind: 'series', path: '/m/tv', exists: false }
			],
			onNext: vi.fn(),
			onChanged: vi.fn(async () => {})
		});
		await fireEvent.click(question()!);
		await save();
		expect(createSetupFolders).toHaveBeenCalledWith([
			{ kind: 'movies', path: '/m/movies', monitorFound: false },
			{ kind: 'series', path: '/m/tv', monitorFound: true }
		]);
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

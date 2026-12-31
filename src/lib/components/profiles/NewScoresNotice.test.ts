// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/svelte';

const { answerNewFormatScores, refreshAll } = vi.hoisted(() => ({
	answerNewFormatScores: vi.fn().mockResolvedValue({}),
	refreshAll: vi.fn().mockResolvedValue(undefined)
}));
vi.mock('#lib/api/settings.js', () => ({ answerNewFormatScores }));
vi.mock('$app/navigation', () => ({ refreshAll }));

const { default: NewScoresNotice } = await import('./NewScoresNotice.svelte');

const offer = {
	profileId: 'balanced',
	profileName: 'Balanced',
	scores: [
		{ id: 'group-a', name: 'GroupA', score: 40, isBanned: false },
		{ id: 'group-b', name: 'GroupB', score: -1_000_000, isBanned: true }
	]
};

describe('NewScoresNotice', () => {
	afterEach(() => {
		cleanup();
		vi.clearAllMocks();
	});

	it('names the profile and what each format would score', () => {
		render(NewScoresNotice, { props: { offer } });
		expect(screen.getByRole('heading', { name: /balanced/i })).toBeTruthy();
		expect(screen.getByText('+40')).toBeTruthy();
		expect(screen.getByText('Never accepted')).toBeTruthy();
	});

	it.each([
		{ button: 'Add the scores', accept: true },
		{ button: 'Keep them at 0', accept: false }
	])('sends the answer "$button"', async ({ button, accept }) => {
		render(NewScoresNotice, { props: { offer } });
		await fireEvent.click(screen.getByRole('button', { name: button }));
		await waitFor(() => expect(refreshAll).toHaveBeenCalled());
		expect(answerNewFormatScores).toHaveBeenCalledWith('balanced', ['group-a', 'group-b'], accept);
	});
});

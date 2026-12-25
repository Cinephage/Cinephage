// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/svelte';
import type { UserRequestSettings } from '#lib/api/requests.js';
import UserQualityLimits from './UserQualityLimits.svelte';

const api = vi.hoisted(() => ({ getRequestSettings: vi.fn(), getScoringProfiles: vi.fn() }));
vi.mock('#lib/api/requests.js', () => ({ getRequestSettings: api.getRequestSettings }));
vi.mock('#lib/api/settings.js', () => ({ getScoringProfiles: api.getScoringProfiles }));
vi.mock('#lib/stores/toast.svelte.js', () => ({ toasts: { error: vi.fn() } }));

const profile = (id: string, minResolution: string | null, isDefault = false) => ({
	id,
	name: id.toUpperCase(),
	minResolution,
	isDefault
});

async function open(own: Partial<UserRequestSettings> = {}) {
	const onupdate = vi.fn();
	const settings = {
		selectableScoringProfileIds: null,
		selectableResolutions: null,
		maxResolution: null,
		...own
	} as UserRequestSettings;
	render(UserQualityLimits, { settings, saving: false, onupdate });
	await screen.findByLabelText('Highest resolution');
	return onupdate;
}
const pick = (label: string, value: string) =>
	fireEvent.change(screen.getByLabelText(label), { target: { value } });

describe('quality limits of a user', () => {
	beforeEach(() => {
		api.getRequestSettings.mockResolvedValue({
			settings: {
				selectableScoringProfileIds: ['hd'],
				selectableResolutions: ['1080p'],
				maxResolution: '1080p'
			}
		});
		api.getScoringProfiles.mockResolvedValue({ profiles: [profile('hd', null, true)] });
	});
	afterEach(() => cleanup());

	it('starts an own list from the global one, and goes back to it', async () => {
		const onupdate = await open();
		expect(screen.queryAllByRole('checkbox')).toHaveLength(0);

		await pick('Selectable quality profiles', 'own');
		expect(onupdate).toHaveBeenLastCalledWith({ selectableScoringProfileIds: ['hd'] });
		await pick('Selectable resolutions', 'own');
		expect(onupdate).toHaveBeenLastCalledWith({ selectableResolutions: ['1080p'] });

		await pick('Highest resolution', 'none');
		expect(onupdate).toHaveBeenLastCalledWith({ maxResolution: 'none' });
		await pick('Highest resolution', 'inherit');
		expect(onupdate).toHaveBeenLastCalledWith({ maxResolution: null });
	});

	it('does not offer a resolution above the ceiling, global or own', async () => {
		await open({ selectableResolutions: ['2160p', '1080p'] });
		const uhd = screen.getByRole<HTMLInputElement>('checkbox', { name: /2160p/ });
		expect([uhd.disabled, uhd.checked]).toEqual([true, false]);
		cleanup();

		await open({ selectableResolutions: ['2160p'], maxResolution: 'none' });
		expect(screen.getByRole<HTMLInputElement>('checkbox', { name: /2160p/ }).disabled).toBe(false);
	});

	it('warns when the default profile starts above the ceiling', async () => {
		api.getScoringProfiles.mockResolvedValue({ profiles: [profile('uhd', '2160p', true)] });
		await open();
		expect(screen.getByText(/would never download anything/)).toBeTruthy();
	});
});

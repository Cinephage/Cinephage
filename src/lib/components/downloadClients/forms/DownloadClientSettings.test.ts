// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/svelte';
import { afterEach, describe, expect, it } from 'vitest';
import DownloadClientSettings from './DownloadClientSettings.svelte';
import { clientDefinitions } from './clientDefinitions.js';

afterEach(cleanup);

const open = (id: string) =>
	render(DownloadClientSettings, {
		props: {
			section: 'categories',
			definition: clientDefinitions.find((definition) => definition.id === id)
		}
	});

describe('the options of a download client', () => {
	it.each(
		clientDefinitions.map(({ id, supportsSeedingLimits }) => ({ id, supportsSeedingLimits }))
	)('has seed goals for $id: $supportsSeedingLimits', ({ id, supportsSeedingLimits }) => {
		open(id);

		const shown = supportsSeedingLimits ? 1 : 0;
		expect(screen.queryAllByLabelText('Seed ratio goal')).toHaveLength(shown);
		expect(screen.queryAllByLabelText('Seed time goal (minutes)')).toHaveLength(shown);
		expect(
			screen.queryAllByLabelText('Remove completed downloads from client once seed goals are met')
		).toHaveLength(shown);
	});

	it('has no category title for a client without categories or priorities', () => {
		open('aria2');

		expect(screen.queryByText('Categories')).toBeNull();
	});
});

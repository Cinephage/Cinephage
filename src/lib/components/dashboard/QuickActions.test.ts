// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render } from '@testing-library/svelte';
import QuickActions from './QuickActions.svelte';

const base = { hasLibraryContent: false, hasMissingEpisodes: false };

function links(config: {
	indexerCount: number;
	downloadClientCount: number;
	rootFolderCount: number;
	tmdbConfigured: boolean;
}): string[] {
	const { container } = render(QuickActions, { props: { ...base, config } });
	return [...container.querySelectorAll('a')].map((link) => link.getAttribute('href') ?? '');
}

describe('QuickActions', () => {
	afterEach(() => cleanup());

	it('offers the setup links on a new install, which already has the streaming indexer', () => {
		const hrefs = links({
			indexerCount: 1,
			downloadClientCount: 0,
			rootFolderCount: 0,
			tmdbConfigured: false
		});
		expect(hrefs.some((href) => href.endsWith('settings/library/libraries?tab=folders'))).toBe(
			true
		);
		expect(hrefs.some((href) => href.endsWith('settings/system/metadata-providers'))).toBe(true);
	});

	it('returns to the usual links once a root folder exists', () => {
		const hrefs = links({
			indexerCount: 1,
			downloadClientCount: 0,
			rootFolderCount: 1,
			tmdbConfigured: true
		});
		expect(hrefs.some((href) => href.endsWith('settings/library/libraries?tab=folders'))).toBe(
			false
		);
		expect(hrefs.some((href) => href.endsWith('discover'))).toBe(true);
	});
});

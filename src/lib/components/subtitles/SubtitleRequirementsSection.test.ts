import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen } from '@testing-library/svelte';
import SubtitleRequirementsSection from './SubtitleRequirementsSection.svelte';

const polish = { tag: 'pl', variant: 'regular' as const, accessibility: 'any' as const };
const key = 'pl|regular|any';

describe('SubtitleRequirementsSection status', () => {
	afterEach(() => cleanup());

	it('says "Missing" when neither a file nor the video has the subtitle', () => {
		render(SubtitleRequirementsSection, {
			props: { requirements: [polish], missingKeys: [key] }
		});
		expect(screen.getByText('Missing')).toBeTruthy();
	});

	it('says "Embedded only" when just the video has it, and explains why', () => {
		render(SubtitleRequirementsSection, {
			props: { requirements: [polish], missingKeys: [key], embeddedOnlyKeys: [key] }
		});
		expect(screen.queryByText('Missing')).toBeNull();
		expect(screen.getByText('Embedded only').getAttribute('title')).toMatch(
			/only external files count/i
		);
	});

	it('says "Available" once the requirement is met', () => {
		render(SubtitleRequirementsSection, { props: { requirements: [polish] } });
		expect(screen.getByText('Available')).toBeTruthy();
	});
});

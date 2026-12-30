import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { backoffCooldownHours } from './FailureCapSpecification.js';
import {
	EpisodeSearchCooldownSpecification,
	MovieSearchCooldownSpecification,
	getNextSearchTime
} from './SearchCooldownSpecification.js';
import type { EpisodeContext, MovieContext } from './types.js';

const NOW = new Date('2026-12-15T12:00:00.000Z');
const hoursAgo = (hours: number) => new Date(NOW.getTime() - hours * 3_600_000).toISOString();

const movie = (lastSearchTime: string | null) => ({ movie: { lastSearchTime } }) as MovieContext;
const episode = (lastSearchTime: string | null) =>
	({ episode: { lastSearchTime } }) as EpisodeContext;

describe('search cooldown with the failure back-off', () => {
	beforeEach(() => {
		vi.useFakeTimers();
		vi.setSystemTime(NOW);
	});
	afterEach(() => {
		vi.useRealTimers();
	});

	it('searches again after a day when nothing failed', async () => {
		const hours = backoffCooldownHours(24, 0);
		const movieSpec = new MovieSearchCooldownSpecification(hours);
		const episodeSpec = new EpisodeSearchCooldownSpecification(hours);

		expect((await movieSpec.isSatisfied(movie(hoursAgo(23)))).accepted).toBe(false);
		expect((await movieSpec.isSatisfied(movie(hoursAgo(25)))).accepted).toBe(true);
		expect((await episodeSpec.isSatisfied(episode(hoursAgo(25)))).accepted).toBe(true);
	});

	it('waits longer than a day after a failure at the default daily interval', async () => {
		const hours = backoffCooldownHours(24, 1);
		const movieSpec = new MovieSearchCooldownSpecification(hours);
		const episodeSpec = new EpisodeSearchCooldownSpecification(hours);

		expect((await movieSpec.isSatisfied(movie(hoursAgo(25)))).accepted).toBe(false);
		expect((await episodeSpec.isSatisfied(episode(hoursAgo(25)))).accepted).toBe(false);
		expect((await movieSpec.isSatisfied(movie(hoursAgo(49)))).accepted).toBe(true);
		expect((await episodeSpec.isSatisfied(episode(hoursAgo(49)))).accepted).toBe(true);
	});

	it('shows the backed-off time as the next search', () => {
		const next = getNextSearchTime(hoursAgo(25), backoffCooldownHours(24, 1));
		expect(next?.toISOString()).toBe('2026-12-16T11:00:00.000Z');
	});

	it('does not let a weekly interval hold an item back for a week', async () => {
		const spec = new MovieSearchCooldownSpecification(backoffCooldownHours(168, 0));
		expect((await spec.isSatisfied(movie(hoursAgo(25)))).accepted).toBe(true);
	});
});

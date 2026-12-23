import { describe, expect, it } from 'vitest';
import { findSupersededPrograms } from './superseded-programs';

const at = (time: string) => `2026-12-23T${time}:00.000Z`;
const slot = (start: string, end: string, externalChannelId = 'c1') => ({
	externalChannelId,
	startTime: at(start),
	endTime: at(end)
});

describe('findSupersededPrograms', () => {
	it('gives up the old slot of a program that moved', () => {
		const old = slot('20:55', '22:30');
		expect(findSupersededPrograms([old], [slot('21:10', '22:45')])).toEqual([old]);
	});

	it('gives up a program that several others replaced', () => {
		const old = slot('20:00', '22:00');
		expect(findSupersededPrograms([old], [slot('19:55', '20:05'), slot('20:05', '20:10')])).toEqual(
			[old]
		);
	});

	it('keeps a program that is listed again at the same time, even if it got longer', () => {
		expect(
			findSupersededPrograms(
				[slot('20:00', '21:00')],
				[slot('20:00', '21:30'), slot('21:30', '22:00')]
			)
		).toEqual([]);
	});

	it('keeps what the new guide says nothing about', () => {
		const past = slot('18:00', '19:00');
		const otherChannel = slot('20:00', '21:00', 'c2');
		expect(findSupersededPrograms([past, otherChannel], [slot('20:00', '21:00')])).toEqual([]);
	});

	it('does not mind neighbours that overlap by a few minutes', () => {
		expect(findSupersededPrograms([slot('19:00', '20:05')], [slot('20:00', '21:00')])).toEqual([]);
	});
});

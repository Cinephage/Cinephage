import { describe, it, expect } from 'vitest';
import { shiftWebVtt } from './webvtt.js';

const SAMPLE = [
	'WEBVTT',
	'',
	'00:00.000 --> 00:02.000',
	'Hello world',
	'',
	'00:02.000 --> 00:05.000',
	'Second line',
	'',
	'01:10.360 --> 01:13.640',
	'I used to think this',
	''
].join('\n');

describe('shiftWebVtt', () => {
	it('returns the text untouched without an offset', () => {
		expect(shiftWebVtt(SAMPLE, 0)).toBe(SAMPLE);
	});

	it('drops cues behind the session start and clamps a straddling cue to 0', () => {
		const shifted = shiftWebVtt(SAMPLE, 3);
		expect(shifted).not.toContain('Hello world');
		expect(shifted).toContain('00:00:00.000 --> 00:00:02.000\nSecond line');
		expect(shifted).toContain('00:01:07.360 --> 00:01:10.640\nI used to think this');
		expect(shifted.startsWith('WEBVTT\n\n')).toBe(true);
	});

	it('keeps hours and cue settings intact', () => {
		const text = 'WEBVTT\n\n1\n02:00:00.000 --> 02:00:03.500 align:start\nTwo hours in\n';
		expect(shiftWebVtt(text, 3600)).toContain(
			'01:00:00.000 --> 01:00:03.500 align:start\nTwo hours in'
		);
	});

	it('passes non-cue blocks through and survives malformed timings', () => {
		const text = 'WEBVTT\n\nNOTE keep me\n\nbad --> timing\n';
		expect(shiftWebVtt(text, 10)).toBe(text);
	});
});

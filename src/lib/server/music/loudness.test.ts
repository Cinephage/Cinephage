import { describe, expect, it } from 'vitest';
import {
	meanLoudnessLufs,
	parseEbur128Summary,
	replayGainDb,
	REPLAYGAIN_REFERENCE_LUFS
} from './loudness.js';

const FFMPEG_STDERR = `[Parsed_ebur128_0 @ 0x55d0] t: 0.1   TARGET:-23 LUFS    M: -120.7 S:-120.7     I: -120.7 LUFS       LRA:   0.0 LU
[Parsed_ebur128_0 @ 0x55d0] Summary:

  Integrated loudness:
    I:         -14.2 LUFS
    Threshold: -24.6 LUFS

  Loudness range:
    LRA:         6.8 LU
    Threshold: -34.9 LUFS
    LRA low:   -20.1 LUFS
    LRA high:  -13.3 LUFS

  True peak:
    Peak:       -1.2 dBFS
`;

describe('parseEbur128Summary', () => {
	it('reads the summary block, not the running meter', () => {
		expect(parseEbur128Summary(FFMPEG_STDERR)).toEqual({
			integratedLufs: -14.2,
			truePeakDbfs: -1.2,
			loudnessRangeLu: 6.8
		});
	});

	it('returns nulls for silent or truncated output', () => {
		expect(parseEbur128Summary('')).toEqual({
			integratedLufs: null,
			truePeakDbfs: null,
			loudnessRangeLu: null
		});
		expect(parseEbur128Summary('Integrated loudness:\n  I: -inf LUFS').integratedLufs).toBeNull();
	});
});

describe('ReplayGain 2.0 gains', () => {
	it('targets the -18 LUFS reference', () => {
		expect(REPLAYGAIN_REFERENCE_LUFS).toBe(-18);
		expect(replayGainDb(-14.2)).toBe(-3.8);
		expect(replayGainDb(-20)).toBe(2);
		expect(replayGainDb(null)).toBeNull();
	});

	it('averages album loudness by energy, not arithmetic mean', () => {
		// Two files at -14 and -20 LUFS: the energy mean (≈ -16) sits nearer the
		// louder one, where an arithmetic mean would say -17.
		expect(meanLoudnessLufs([-14, -20])).toBe(-16);
		expect(meanLoudnessLufs([-14, -20])).not.toBe(-17);
		expect(meanLoudnessLufs([null, -18])).toBe(-18);
		expect(meanLoudnessLufs([null])).toBeNull();
	});
});

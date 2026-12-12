/**
 * Subtitle Sync Engine - High-Level Orchestrator
 *
 * Provides the main entry point for subtitle synchronization.
 * Handles the full pipeline:
 *
 * 1. Read input files (reference subtitle/video + incorrect subtitle)
 * 2. Parse subtitles to TimeSpan arrays
 * 3. If reference is video, extract speech segments via VAD
 * 4. Preprocess spans (sort, merge, remove zero-length)
 * 5. Run alignment (nosplit or split-aware)
 * 6. Map per-span deltas back to original cues
 * 7. Apply deltas to the subtitle content
 * 8. Write the synced subtitle file
 */

import { readFile, writeFile } from 'node:fs/promises';
import { applyMediaFileMode } from '#lib/server/filesystem/mkdir-helpers.js';
import { decodeSubtitleText } from '../encoding.js';

import type { SubtitleFormat } from '../types.js';
import type {
	ProgressHandler,
	ReferenceSource,
	SyncOptions,
	SyncResult,
	TimeDelta,
	TimeSpan
} from './types.js';
import { NO_PROGRESS, createTimeSpan } from './types.js';
import {
	parseSubtitleToSpans,
	parseSubtitleToCues,
	applyDeltas,
	applyTimeMapping,
	detectFormat,
	type ParsedCue
} from './parsers.js';
import { prepareTimeSpans, type PreparedSpans } from './prepare.js';
import { standardScoring, denormalizeSplitPenalty } from './scoring.js';
import { alignWithSplits } from './align-split.js';
import { getOffsetBounds } from './align-nosplit.js';
import {
	applyTransform,
	BASELINE_MIN_GAIN,
	findBestTransform,
	scoreTransform,
	type TransformSearchResult
} from './transform-search.js';
import { extractSpeechSegments, mergeCloseSegments } from './vad.js';
import { findEmbeddedReference } from './embedded-tracks.js';
import { createChildLogger } from '#lib/logging/index.js';

const logger = createChildLogger({ module: 'SubtitleSyncEngine', logDomain: 'subtitles' });

/**
 * Maximum number of VAD speech segments to pass to alignment.
 * If VAD produces more than this, we progressively merge nearby segments.
 * 5000 spans is generous for accurate alignment while keeping memory bounded.
 */
const MAX_VAD_SPANS = 5000;

/**
 * Largest offset (ms, either direction) applied when syncing against video.
 * Real release-to-release offsets are seconds, rarely more than a minute;
 * anything further is far more likely a spurious VAD match than a real shift.
 */
const DEFAULT_VIDEO_MAX_OFFSET_MS = 120_000;

/** This many cues at 00:00:00 mark a subtitle damaged by an earlier shift. */
const MIN_COLLAPSED_CUES = 3;

/**
 * Furthest a run of cues may move from the subtitle's median shift in split
 * mode. A different cut moves a run by seconds, a missing scene by a minute
 * or two; a run several minutes away is cues the reference does not have,
 * matched to the wrong place.
 */
export const MAX_SPLIT_DEVIATION_MS = 120_000;

/** Room past MAX_SPLIT_DEVIATION_MS for the split search, whose median may drift. */
const SPLIT_WINDOW_MARGIN_MS = 30_000;

/**
 * Share of the cues a split alignment against an embedded track must match
 * (its score, one point at most per matched cue, over the smaller cue count)
 * to be kept. A subtitle of the same film lands well above 0.8, even against a
 * track in another language; one made for another cut or another film stays
 * near 0.3, as split mode stitches chance overlaps into minutes-long shifts.
 */
const MIN_SPLIT_MATCH_SHARE = 0.5;

/**
 * Synchronize a subtitle file to a reference (another subtitle or video).
 *
 * This is the main entry point for the native subtitle sync engine.
 *
 * @param options - Sync configuration
 * @returns Sync result with offset info and status
 */
export async function syncSubtitles(options: SyncOptions): Promise<SyncResult> {
	const startTime = performance.now();
	const progress = options.progress ?? NO_PROGRESS;
	const splitPenalty = options.splitPenalty ?? 7;
	const noSplits = options.noSplits ?? false;

	try {
		// Step 1: Read incorrect subtitle file
		// Decoded for its real encoding: reading a Windows-1252 file as UTF-8
		// would turn every accented letter into U+FFFD when it is written back.
		const decoded = decodeSubtitleText(await readFile(options.subtitlePath));
		const subtitleContent = decoded.text;
		const subtitleFormat = detectFormat(subtitleContent);

		if (subtitleFormat === 'unknown') {
			return {
				success: false,
				offsetMs: 0,
				splitCount: 0,
				score: 0,
				error: `Unsupported subtitle format: ${options.subtitlePath}`,
				alignmentTimeMs: performance.now() - startTime
			};
		}

		// Step 2: Parse incorrect subtitle to spans
		const rawInSpans = parseSubtitleToSpans(subtitleContent, subtitleFormat);
		const inCues = parseSubtitleToCues(subtitleContent, subtitleFormat);

		if (rawInSpans.length === 0) {
			return {
				success: false,
				offsetMs: 0,
				splitCount: 0,
				score: 0,
				error: 'No subtitle cues found in input file',
				alignmentTimeMs: performance.now() - startTime
			};
		}

		// Cues stacked at 00:00:00 were pushed before the start by an earlier
		// bad shift: their real times are lost, and aligning the rest around
		// them only spreads the damage.
		const collapsedCues = inCues.filter((cue) => cue.startTime === 0 && cue.endTime === 0).length;
		if (collapsedCues >= MIN_COLLAPSED_CUES) {
			return {
				success: false,
				offsetMs: 0,
				splitCount: 0,
				score: 0,
				error: `Subtitle has ${collapsedCues} cues collapsed at 00:00:00 from an earlier bad shift; download it again`,
				alignmentTimeMs: performance.now() - startTime
			};
		}

		// Step 3: Get reference spans
		let rawRefSpans: TimeSpan[];
		let referenceSource: ReferenceSource = options.referenceType === 'video' ? 'audio' : 'subtitle';

		const embedded =
			options.referenceType === 'video' && options.useEmbeddedTracks !== false
				? await findEmbeddedReference(options.referencePath, {
						language: options.subtitleLanguage,
						subtitleCueCount: rawInSpans.length
					})
				: null;

		if (embedded) {
			// A subtitle track muxed into the video is timed against it: a far
			// better reference than speech detected in the audio.
			logger.info(
				{
					streamIndex: embedded.track.index,
					codec: embedded.track.codec,
					language: embedded.track.language,
					cues: embedded.spans.length
				},
				'Using an embedded subtitle track as sync reference'
			);
			rawRefSpans = embedded.spans;
			referenceSource = 'embedded';
		} else if (options.referenceType === 'video') {
			// Extract speech segments from video via VAD
			logger.info('Extracting speech segments from video for sync reference...');
			rawRefSpans = await extractSpeechSegments(options.referencePath);

			// Downsample if VAD produced too many segments (memory protection)
			if (rawRefSpans.length > MAX_VAD_SPANS) {
				const originalCount = rawRefSpans.length;
				rawRefSpans = downsampleSpans(rawRefSpans, MAX_VAD_SPANS);
				logger.info(
					`Downsampled VAD segments: ${originalCount} → ${rawRefSpans.length} (max ${MAX_VAD_SPANS})`
				);
			}
		} else {
			// Parse reference subtitle
			const refContent = decodeSubtitleText(await readFile(options.referencePath)).text;
			rawRefSpans = parseSubtitleToSpans(refContent);
		}

		if (rawRefSpans.length === 0) {
			return {
				success: false,
				offsetMs: 0,
				splitCount: 0,
				score: 0,
				error: 'No reference spans found (empty reference)',
				alignmentTimeMs: performance.now() - startTime
			};
		}

		// A synced subtitle of the same video, used only to propose a transform
		// that the audio must then confirm (see alignConstant).
		const hintSpans =
			options.referenceType === 'video' && options.hintSubtitlePath
				? parseSubtitleToSpans(decodeSubtitleText(await readFile(options.hintSubtitlePath)).text)
				: undefined;

		// Step 4: Preprocess spans
		const prepRef = prepareTimeSpans(rawRefSpans);
		const prepIn = prepareTimeSpans(rawInSpans);

		if (prepRef.spans.length === 0 || prepIn.spans.length === 0) {
			return {
				success: false,
				offsetMs: 0,
				splitCount: 0,
				score: 0,
				error: 'No valid spans after preprocessing',
				alignmentTimeMs: performance.now() - startTime
			};
		}

		// Step 5: Run alignment
		// Video references use constant mode (one framerate ratio + one offset):
		// split-mode DP over dense VAD segments costs too much memory.
		const effectiveNoSplits = noSplits || referenceSource === 'audio';

		if (referenceSource === 'audio' && !noSplits) {
			logger.info(
				'Using constant mode for video reference (split mode disabled for memory safety)'
			);
		}

		// Speech detection can match the wrong stretch of audio, so the offset
		// it may apply is bounded; subtitle references are trusted in full.
		const maxAbsOffset =
			options.maxOffsetMs ??
			(referenceSource === 'audio' ? DEFAULT_VIDEO_MAX_OFFSET_MS : undefined);

		// Steps 6-7: Map the alignment back onto the cues and rewrite them
		let aligned: AlignedSubtitle;
		if (effectiveNoSplits || prepIn.spans.length === 1) {
			aligned = alignConstant(
				subtitleContent,
				subtitleFormat,
				prepRef.spans,
				rawInSpans,
				maxAbsOffset,
				hintSpans
			);
		} else if (referenceSource === 'embedded') {
			aligned =
				alignSplitWithFramerate(
					subtitleContent,
					subtitleFormat,
					prepRef.spans,
					rawInSpans,
					inCues,
					{
						splitPenalty,
						progress
					}
				) ??
				alignConstant(subtitleContent, subtitleFormat, prepRef.spans, rawInSpans, maxAbsOffset);
		} else {
			aligned = alignSplit(subtitleContent, subtitleFormat, prepRef.spans, prepIn, inCues.length, {
				splitPenalty,
				progress
			});
		}
		aligned.result.referenceSource = referenceSource;

		const outputPath = options.outputPath ?? options.subtitlePath;
		// In place, an untouched UTF-8 subtitle is left alone; anything else is
		// written, which also stores a legacy-encoded subtitle as UTF-8.
		const leaveInPlace =
			!options.outputPath && aligned.result.unchanged === true && decoded.encoding === 'utf-8';
		if (!leaveInPlace) {
			await writeFile(
				outputPath,
				aligned.syncedContent,
				options.outputPath ? { encoding: 'utf-8', flag: 'wx' } : 'utf-8'
			);
			await applyMediaFileMode(outputPath);
			logger.info(`Synced subtitle written to ${outputPath}`);
		}

		return {
			success: true,
			...aligned.result,
			alignmentTimeMs: performance.now() - startTime
		};
	} catch (error) {
		const alignmentTimeMs = performance.now() - startTime;
		const message = error instanceof Error ? error.message : String(error);

		logger.error(`Subtitle sync failed: ${message}`);

		return {
			success: false,
			offsetMs: 0,
			splitCount: 0,
			score: 0,
			error: message,
			alignmentTimeMs
		};
	}
}

/** Rewritten subtitle content plus the result fields describing it. */
interface AlignedSubtitle {
	syncedContent: string;
	result: Omit<SyncResult, 'success' | 'alignmentTimeMs' | 'error'>;
}

/**
 * Constant mode: one framerate ratio and one offset for the whole file, kept
 * only when it clearly beats the subtitle's current timing.
 */
function alignConstant(
	subtitleContent: string,
	subtitleFormat: SubtitleFormat,
	refSpans: TimeSpan[],
	rawInSpans: TimeSpan[],
	maxAbsOffset: number | undefined,
	hintSpans?: TimeSpan[]
): AlignedSubtitle {
	let transform = findBestTransform(refSpans, rawInSpans, {
		scoreFn: standardScoring,
		maxAbsOffset
	});
	if (!transform.applied && hintSpans && hintSpans.length > 0) {
		transform = confirmHintTransform(refSpans, rawInSpans, hintSpans, transform, maxAbsOffset);
	}

	logger.info(
		`Constant alignment complete: ratio=${transform.ratio.toFixed(5)}, offset=${transform.delta}ms, ` +
			`score=${transform.score.toFixed(4)}, baseline=${transform.baselineScore.toFixed(4)}, ` +
			`candidate=${transform.candidateScore.toFixed(4)}, runnerUp=${transform.runnerUpScore.toFixed(4)}, ` +
			`applied=${transform.applied}`
	);

	return {
		syncedContent: transform.applied
			? applyTimeMapping(subtitleContent, (ms) => applyTransform(ms, transform), subtitleFormat)
			: subtitleContent,
		result: {
			offsetMs: transform.delta,
			splitCount: 1,
			score: transform.score,
			framerateRatio: transform.ratio,
			unchanged: !transform.applied
		}
	};
}

/**
 * The audio alignment was inconclusive: align the subtitle to a sibling
 * subtitle of the same video that was synced against it (cue to cue, a far
 * crisper match than voice activity), then keep that transform only when the
 * audio confirms it, scoring clearly above the subtitle as it is. A sibling
 * that was itself synced wrongly then cannot drag this subtitle along.
 */
function confirmHintTransform(
	refSpans: TimeSpan[],
	rawInSpans: TimeSpan[],
	hintSpans: TimeSpan[],
	audio: TransformSearchResult,
	maxAbsOffset: TimeDelta | undefined
): TransformSearchResult {
	const hint = findBestTransform(prepareTimeSpans(hintSpans).spans, rawInSpans, {
		scoreFn: standardScoring,
		maxAbsOffset
	});
	if (!hint.applied) {
		logger.info('Sibling-subtitle alignment inconclusive; subtitle left as it is');
		return audio;
	}

	const audioScore = scoreTransform(refSpans, rawInSpans, hint, standardScoring);
	const confirmed = audioScore > audio.baselineScore * (1 + BASELINE_MIN_GAIN);
	logger.info(
		`Sibling-subtitle alignment: ratio=${hint.ratio.toFixed(5)}, offset=${hint.delta}ms, ` +
			`audioScore=${audioScore.toFixed(4)}, baseline=${audio.baselineScore.toFixed(4)}, ` +
			`confirmed=${confirmed}`
	);
	if (!confirmed) return audio;

	return {
		...audio,
		ratio: hint.ratio,
		delta: hint.delta,
		score: audioScore,
		applied: true
	};
}

/**
 * Split-aware mode: a separate offset per run of cues.
 */
function alignSplit(
	subtitleContent: string,
	subtitleFormat: SubtitleFormat,
	refSpans: TimeSpan[],
	prepIn: PreparedSpans,
	numCues: number,
	opts: { splitPenalty: number; progress: ProgressHandler }
): AlignedSubtitle {
	const penalty = denormalizeSplitPenalty(refSpans.length, prepIn.spans.length, opts.splitPenalty);
	const aligned = alignWithSplits(refSpans, prepIn.spans, penalty, standardScoring, opts.progress);
	const splitCount = new Set(aligned.deltas).size;

	logger.info(
		`Split alignment complete: ${splitCount} distinct offsets, score=${aligned.score.toFixed(4)}`
	);

	// Map prepared-span deltas back to original cue deltas
	const perCueDeltas = mapDeltasToCues(aligned.deltas, prepIn.indices, numCues);

	// Primary offset: median of per-cue deltas
	const sortedDeltas = [...perCueDeltas].sort((a, b) => a - b);

	return {
		syncedContent: applyDeltas(subtitleContent, perCueDeltas, subtitleFormat),
		result: {
			offsetMs: sortedDeltas[Math.floor(sortedDeltas.length / 2)],
			perCueDeltas: splitCount > 1 ? perCueDeltas : undefined,
			splitCount,
			score: aligned.score
		}
	};
}

/**
 * Split-aware mode after a framerate correction. A subtitle made for another
 * framerate (25 fps against 23.976) drifts by a minute or more over an
 * episode; split mode alone would chase that drift with a staircase of
 * offsets. The constant search finds the ratio first, then the splits handle
 * what a single ratio cannot: a different cut, an added scene.
 */
function alignSplitWithFramerate(
	subtitleContent: string,
	subtitleFormat: SubtitleFormat,
	refSpans: TimeSpan[],
	rawInSpans: TimeSpan[],
	inCues: ParsedCue[],
	opts: { splitPenalty: number; progress: ProgressHandler }
): AlignedSubtitle | null {
	const transform = findBestTransform(refSpans, rawInSpans, { scoreFn: standardScoring });
	const ratio = transform.applied ? transform.ratio : 1;
	const scale = (ms: number) => Math.round(ms * ratio);

	let content = subtitleContent;
	let inSpans = rawInSpans;
	if (ratio !== 1) {
		logger.info(`Framerate correction before split alignment: ratio=${ratio.toFixed(5)}`);
		content = applyTimeMapping(subtitleContent, scale, subtitleFormat);
		inSpans = rawInSpans.map((s) => createTimeSpan(scale(s.start), scale(s.end)));
	}

	const prepIn = prepareTimeSpans(inSpans);
	const penalty = denormalizeSplitPenalty(refSpans.length, prepIn.spans.length, opts.splitPenalty);
	// Shifts end up within MAX_SPLIT_DEVIATION_MS of the median anyway, so the
	// search stays around the offset found above: over a whole film the split
	// buffers took more than 2 GB and crashed the server.
	const center = transform.applied ? transform.delta : transform.identityDelta;
	const [minOffset, maxOffset] = getOffsetBounds(refSpans, prepIn.spans);
	const halfWindow = MAX_SPLIT_DEVIATION_MS + SPLIT_WINDOW_MARGIN_MS;
	const aligned = alignWithSplits(refSpans, prepIn.spans, penalty, standardScoring, opts.progress, [
		Math.max(minOffset, center - halfWindow),
		Math.min(maxOffset, center + halfWindow)
	]);
	const deltas = boundSplitDeltas(mapDeltasToCues(aligned.deltas, prepIn.indices, inCues.length));

	// A cue moved before the start of the video means the alignment went
	// wrong there; one offset for the whole file is the safer answer.
	if (inCues.some((cue, i) => cue.startTime > 0 && scale(cue.startTime) + deltas[i] < 0)) {
		logger.warn('Split alignment would move cues before the start of the video; using one offset');
		return null;
	}

	const splitCount = new Set(deltas).size;
	logger.info(
		`Split alignment complete: ${splitCount} distinct offsets, score=${aligned.score.toFixed(4)}`
	);

	const matchShare = aligned.score / Math.min(refSpans.length, prepIn.spans.length);
	if (matchShare < MIN_SPLIT_MATCH_SHARE) {
		logger.warn(
			{ matchShare: Number(matchShare.toFixed(3)), splitCount },
			'Split alignment matches too few cues of the embedded track; using one offset'
		);
		return null;
	}

	const sorted = [...deltas].sort((a, b) => a - b);
	const offsetMs = sorted[Math.floor(sorted.length / 2)] ?? 0;
	const moved = ratio !== 1 || deltas.some((d) => d !== 0);
	return {
		syncedContent: moved ? applyDeltas(content, deltas, subtitleFormat) : subtitleContent,
		result: {
			offsetMs,
			perCueDeltas: splitCount > 1 ? deltas : undefined,
			splitCount,
			score: aligned.score,
			framerateRatio: ratio,
			unchanged: !moved
		}
	};
}

/**
 * Bring every per-cue shift within MAX_SPLIT_DEVIATION_MS of the median: a
 * cue beyond it takes the shift of its nearest neighbour inside the bound.
 */
export function boundSplitDeltas(
	deltas: TimeDelta[],
	maxDeviation: number = MAX_SPLIT_DEVIATION_MS
): TimeDelta[] {
	if (deltas.length === 0) return deltas;
	const sorted = [...deltas].sort((a, b) => a - b);
	const median = sorted[Math.floor(sorted.length / 2)];
	const within = (d: TimeDelta) => Math.abs(d - median) <= maxDeviation;
	return deltas.map((delta, i) => {
		if (within(delta)) return delta;
		for (let step = 1; step < deltas.length; step++) {
			if (i - step >= 0 && within(deltas[i - step])) return deltas[i - step];
			if (i + step < deltas.length && within(deltas[i + step])) return deltas[i + step];
		}
		return median;
	});
}

/**
 * Map per-prepared-span deltas back to per-original-cue deltas.
 *
 * The preprocessing pipeline may have merged/reordered spans, so we
 * need the index mapping to assign the correct delta to each original cue.
 *
 * @param preparedDeltas - One delta per prepared span
 * @param indices - Mapping from original index to prepared index
 * @param numCues - Number of original cues
 */
export function mapDeltasToCues(
	preparedDeltas: TimeDelta[],
	indices: number[],
	numCues: number
): TimeDelta[] {
	const cueDeltas = new Array<TimeDelta>(numCues);

	for (let i = 0; i < numCues; i++) {
		if (i < indices.length) {
			const prepIdx = indices[i];
			cueDeltas[i] = prepIdx < preparedDeltas.length ? preparedDeltas[prepIdx] : 0;
		} else {
			cueDeltas[i] = 0;
		}
	}

	return cueDeltas;
}

/**
 * Quick constant-offset sync (convenience function).
 *
 * Parses, aligns with nosplit, applies offset, and returns the result.
 * Useful for simple cases where you just need a single offset.
 */
export async function quickOffsetSync(
	subtitlePath: string,
	referencePath: string,
	referenceType: 'video' | 'subtitle' = 'subtitle',
	outputPath?: string
): Promise<SyncResult> {
	return syncSubtitles({
		referenceType,
		referencePath,
		subtitlePath,
		outputPath,
		noSplits: true
	});
}

/**
 * Downsample a span array by progressively merging close segments.
 *
 * Increases the merge gap until the span count is at or below `maxCount`.
 * Starts with a 500ms gap and doubles each iteration.
 *
 * @param spans - Input time spans (must be sorted by start time)
 * @param maxCount - Maximum number of spans to return
 * @returns Downsampled spans
 */
export function downsampleSpans(spans: TimeSpan[], maxCount: number): TimeSpan[] {
	let result = spans;
	let gap = 500;

	while (result.length > maxCount && gap < 60000) {
		result = mergeCloseSegments(result, gap);
		gap *= 2;
	}

	return result;
}

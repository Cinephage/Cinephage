/**
 * Resolution tiers from probed video dimensions.
 *
 * Height alone downgrades cropped widescreen releases: a 2.40:1 1080p encode
 * is 1920x800 and a 2.40:1 UHD encode is 3840x1608, so classifying on height
 * reads them as 720p and 1080p. A frame is placed in the highest tier that
 * either its width or its height reaches. The width floors sit below the
 * nominal widths so slightly cropped frames (1916, 3824, ...) still qualify.
 *
 * Client-safe: used by server loaders and by dashboard components.
 */

export type ResolutionTier = 2160 | 1440 | 1080 | 720 | 576 | 480;

const TIERS: ReadonlyArray<{ tier: ResolutionTier; minWidth: number; minHeight: number }> = [
	{ tier: 2160, minWidth: 3200, minHeight: 2160 },
	{ tier: 1440, minWidth: 2400, minHeight: 1440 },
	{ tier: 1080, minWidth: 1800, minHeight: 1080 },
	{ tier: 720, minWidth: 1200, minHeight: 720 },
	{ tier: 576, minWidth: 1000, minHeight: 576 },
	{ tier: 480, minWidth: 640, minHeight: 480 }
];

const isDimension = (value: number | null | undefined): value is number =>
	typeof value === 'number' && Number.isFinite(value) && value > 0;

/**
 * The tier a frame belongs to: a {@link ResolutionTier}, 0 for anything below
 * 480p, or null when neither dimension is known.
 */
export function resolutionTier(
	width: number | null | undefined,
	height: number | null | undefined
): ResolutionTier | 0 | null {
	const w = isDimension(width) ? width : 0;
	const h = isDimension(height) ? height : 0;
	if (w === 0 && h === 0) return null;
	for (const { tier, minWidth, minHeight } of TIERS) {
		if (w >= minWidth || h >= minHeight) return tier;
	}
	return 0;
}

/**
 * Storage-dashboard label for a frame: 4K, 1080p, 720p, 480p or SD. 1440p is
 * folded into 1080p and 576p into 480p, matching the buckets the dashboard
 * and Media Explorer filters have always used.
 */
export function dimensionsToResolutionLabel(
	width: number | null | undefined,
	height: number | null | undefined
): string | null {
	const tier = resolutionTier(width, height);
	if (tier === null) return null;
	if (tier === 2160) return '4K';
	if (tier >= 1080) return '1080p';
	if (tier === 720) return '720p';
	if (tier >= 480) return '480p';
	return 'SD';
}

/**
 * Normalize a stored/parsed resolution (`2160p`, `1080p`, `4k`, ...) to the
 * dashboard label set, so files labelled from a release name and files
 * labelled from probed dimensions land in the same bucket. Returns null for
 * empty or unknown values.
 */
export function normalizeResolutionLabel(value: string | null | undefined): string | null {
	if (!value) return null;
	const v = value.trim().toLowerCase();
	if (!v || v === 'unknown' || v === 'undefined') return null;
	if (v === '4k' || v === 'uhd' || v === '2160p') return '4K';
	if (v === '1440p' || v === '1080p' || v === '1080i') return '1080p';
	if (v === '720p') return '720p';
	if (v === '576p' || v === '576i' || v === '480p' || v === '480i') return '480p';
	if (v === 'sd') return 'SD';
	return value;
}

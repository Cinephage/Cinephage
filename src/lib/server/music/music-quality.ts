/**
 * Movie/tv `downloadHistory.quality` is shaped resolution/source/codec/hdr; a
 * music release has none of those, but the Activity badges just render
 * whatever lands in `codec`/`source`/`hdr`, so format, bit depth or bitrate,
 * and sample rate fill the same three slots and Activity shows something
 * instead of nothing for a music grab or import.
 */
export function musicQualityTags(info: {
	format?: string | null;
	bitDepth?: number | null;
	bitrateKbps?: number | null;
	sampleRateHz?: number | null;
}): { codec?: string; source?: string; hdr?: string } | undefined {
	// "unknown" is the parser's word for a name that states no format: no badge.
	const format = info.format && info.format !== 'unknown' ? info.format : null;
	if (!format && !info.bitDepth && !info.bitrateKbps && !info.sampleRateHz) return undefined;
	return {
		codec: format?.toUpperCase(),
		source: info.bitDepth
			? `${info.bitDepth}-bit`
			: info.bitrateKbps
				? `${info.bitrateKbps} kbps`
				: undefined,
		hdr: info.sampleRateHz ? `${(info.sampleRateHz / 1000).toLocaleString()} kHz` : undefined
	};
}

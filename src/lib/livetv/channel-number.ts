/** Validates lineup numbers and assigns provider or position defaults. */

export interface ChannelNumberSource {
	/** The lineup item's assigned number, if any. */
	channelNumber: number | null;
	/** The cached channel's provider number, free text. */
	providerNumber: string | null;
	/** The lineup item's position, used when neither number exists. */
	position: number;
}

export function isLineupChannelNumber(value: unknown): value is number {
	return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/**
 * Leading digits of a provider channel number, or null when it has none.
 * Providers hand `num` out as text and it can carry a suffix ("12 HD").
 */
export function parseProviderChannelNumber(value: string | null | undefined): number | null {
	if (!value) return null;
	const match = /^\s*(\d{1,6})\b/.exec(value);
	if (!match) return null;
	const parsed = Number(match[1]);
	return Number.isSafeInteger(parsed) ? parsed : null;
}

/**
 * The assigned number, or the provider's number for older data without one.
 */
export function channelNumberOrNull(source: ChannelNumberSource): number | null {
	if (isLineupChannelNumber(source.channelNumber)) return source.channelNumber;
	return parseProviderChannelNumber(source.providerNumber);
}

/** The number a lineup item is displayed on. */
export function resolveChannelNumber(source: ChannelNumberSource): number {
	return channelNumberOrNull(source) ?? source.position;
}

interface NumberCandidates {
	channelNumber?: unknown;
	providerNumber?: string | null;
	position: number;
}

/** Reserve valid saved numbers before provider numbers, then try position and free slots. */
export function assignLineupNumbers(
	rows: NumberCandidates[],
	reserved: Iterable<number> = []
): number[] {
	const used = new Set(reserved);
	function reserve(value: unknown) {
		if (!isLineupChannelNumber(value) || used.has(value)) return undefined;
		used.add(value);
		return value;
	}

	const numbers = rows.map((row) => reserve(row.channelNumber));
	for (const [index, row] of rows.entries()) {
		numbers[index] ??= reserve(parseProviderChannelNumber(row.providerNumber));
	}
	for (const [index, row] of rows.entries()) {
		numbers[index] ??= reserve(row.position);
	}

	let next = 1;
	return numbers.map((number) => {
		if (number !== undefined) return number;
		while (used.has(next)) next++;
		return next++;
	});
}

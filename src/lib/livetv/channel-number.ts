/**
 * What a Live TV channel's number is.
 *
 * A lineup item carries the user's own `channelNumber`; the provider's number
 * lives on the cached channel as free text ("101", "101 HD", sometimes junk).
 * The lineup used to fall back to the item's `position` - the row index - so
 * "#" showed whichever slot a channel happened to occupy, and editing a number
 * changed the label while the row stayed put (#722). One rule answers the
 * question everywhere it is asked: the user's number, else the provider's when
 * it parses as one, else the slot the channel occupies.
 */

export interface ChannelNumberSource {
	/** The lineup item's user-set number, if any. */
	channelNumber: number | null;
	/** The cached channel's provider number, free text. */
	providerNumber: string | null;
	/** The lineup item's position, used when neither number exists. */
	position: number;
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
 * The channel's own number: the user's, else the provider's, else null when
 * the channel has no number at all.
 *
 * Ordering uses this - not `resolveChannelNumber` - so a channel that has been
 * given a number sorts among the numbered channels instead of tying with
 * whichever unnumbered channel happens to sit in that slot.
 */
export function channelNumberOrNull(source: ChannelNumberSource): number | null {
	if (typeof source.channelNumber === 'number') return source.channelNumber;
	return parseProviderChannelNumber(source.providerNumber);
}

/** The number a lineup item is displayed on. */
export function resolveChannelNumber(source: ChannelNumberSource): number {
	return channelNumberOrNull(source) ?? source.position;
}

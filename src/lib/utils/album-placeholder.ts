/**
 * A stable background hue for an album with no cover, so the same title always
 * gets the same color instead of a random one on every render.
 */
export function albumPlaceholderHue(title: string): number {
	let hash = 0;
	for (let i = 0; i < title.length; i++) {
		hash = (hash * 31 + title.charCodeAt(i)) >>> 0;
	}
	return hash % 360;
}

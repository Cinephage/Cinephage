/**
 * A path as the client path mapping writes it: with forward slashes on every
 * system. Node takes them on Windows too, but plain text comparisons do not.
 */
export function asMappedPath(path: string): string {
	return path.replaceAll('\\', '/');
}

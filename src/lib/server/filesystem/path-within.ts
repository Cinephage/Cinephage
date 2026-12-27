import { isAbsolute, relative, sep } from 'node:path';

/**
 * Whether two paths, both absolute or both below the same folder, name the same
 * place: Windows takes either separator and ignores case.
 */
export function isSamePath(first: string, second: string): boolean {
	return relative(first, second) === '';
}

/**
 * The path of `path` below `folder`, in the platform's own separators, or null
 * when it is the folder itself or not in there.
 *
 * Comparing with `folder + '/'` never matches on Windows, and matches nothing
 * below a folder that already ends with a separator, such as a drive root.
 */
export function relativeWithin(folder: string, path: string): string | null {
	const rest = relative(folder, path);
	if (rest === '' || rest === '..' || rest.startsWith(`..${sep}`) || isAbsolute(rest)) return null;
	return rest;
}

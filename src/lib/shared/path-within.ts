/**
 * Path comparison without node:path, for the browser and for paths of another
 * machine: the shape of the folder says which system the paths come from.
 */
function comparable(path: string, isWindows: boolean): string {
	return (isWindows ? path.replace(/\\/g, '/') : path).replace(/\/+$/, '');
}

const isWindowsPath = (path: string) => /^([a-z]:|\\)/i.test(path);

/** The path of a title below a folder, or null when it is not in there. */
export function pathWithin(folder: string, path: string): string | null {
	const isWindows = isWindowsPath(folder);
	const [parent, child] = [comparable(folder, isWindows), comparable(path, isWindows)];
	return child.startsWith(`${parent}/`) ? child.slice(parent.length + 1) : null;
}

/** Whether a path is the folder itself or something in it. */
export function isSameOrWithin(folder: string, path: string): boolean {
	const isWindows = isWindowsPath(folder);
	return (
		comparable(folder, isWindows) === comparable(path, isWindows) ||
		pathWithin(folder, path) !== null
	);
}

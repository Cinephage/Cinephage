import { existsSync } from 'node:fs';
import { basename, dirname, extname, join } from 'node:path';
import { isSamePath } from '#lib/server/filesystem/path-within.js';

interface VersionFile {
	relativePath: string;
	quality?: { resolution?: string } | null;
}

/** `Movie (2020).mkv` as `Movie (2020) - 1080p.mkv`, which media servers list as a version. */
function withResolution(fileName: string, resolution: string | undefined): string {
	const extension = extname(fileName);
	return `${basename(fileName, extension)} - ${resolution ?? 'unknown'}${extension}`;
}

/**
 * The name for one version of a movie that keeps several resolutions.
 *
 * A file name format does not have to contain the quality, and then two versions
 * from one release group get the same name: writing the second would destroy the
 * first. Only a name that another resolution already has is changed. A row whose
 * file is gone from the disk holds no name: there is nothing left to destroy.
 */
export function movieVersionFileName(
	fileName: string,
	resolution: string | undefined,
	existingFiles: VersionFile[],
	movieFolder: string
): string {
	const taken = existingFiles.some(
		(file) =>
			isSamePath(file.relativePath, fileName) &&
			file.quality?.resolution !== resolution &&
			existsSync(join(movieFolder, file.relativePath))
	);
	return taken ? withResolution(fileName, resolution) : fileName;
}

/**
 * The name a rename should give a movie file: its present one if that only
 * differs by the resolution {@link movieVersionFileName} added.
 */
export function keepVersionSuffix(
	currentRelativePath: string,
	newFileName: string,
	resolution: string | undefined
): string {
	const versioned = withResolution(newFileName, resolution);
	return isSamePath(currentRelativePath, join(dirname(currentRelativePath), versioned))
		? versioned
		: newFileName;
}

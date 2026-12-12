/**
 * Lazily fetches the Cinephage Jellyfin plugin build for installs that never
 * ran the Docker build stage (jellyfin-plugin/dist is baked into the image
 * there, see Dockerfile's `jellyfin-plugin` stage) - chiefly bare-metal
 * installs, whose only prerequisites are Node/npm/git, not the .NET SDK and
 * Docker the plugin itself needs to build.
 *
 * CI zips jellyfin-plugin/dist/ and attaches it to every GitHub release as
 * `jellyfin-plugin-dist.zip`. This downloads that asset from the latest
 * release and caches it under the data directory the first time
 * readPluginBuild() can't find a compatible build locally - the same
 * download-into-the-data-dir-on-first-use shape as the managed yt-dlp binary
 * (src/lib/server/music/playback/ytdlp.ts) and the channel logo library.
 */
import { mkdir, rename, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import AdmZip from 'adm-zip';
import { createChildLogger } from '#lib/logging/index.js';

const logger = createChildLogger({ module: 'JellyfinPluginRemoteBuild', logDomain: 'system' });

const GITHUB_REPO = 'Cinephage/Cinephage';
const RELEASE_ASSET_NAME = 'jellyfin-plugin-dist.zip';
const DOWNLOAD_TIMEOUT_MS = 30_000;

/** A failed attempt is worth retrying; a machine that was offline may not be. */
const RETRY_TTL_MS = 10 * 60 * 1000;

interface GithubReleaseAsset {
	name: string;
	browser_download_url: string;
}

export function remotePluginDistDir(): string {
	return join(process.env.DATA_DIR ?? 'data', 'jellyfin-plugin', 'dist');
}

let lastAttempt: { at: number; ok: boolean } | null = null;

/**
 * Downloads and extracts the latest published plugin build into the data
 * directory, unless a recent attempt already succeeded or failed. The
 * fetch always targets "latest" rather than the running Cinephage version:
 * bare-metal checkouts have no reliable way to know their own release tag
 * (package.json's version is a permanent placeholder - semantic-release
 * never bumps it here), and the plugin's own compatibility is governed by
 * the Jellyfin ABI it targets, not by which Cinephage version fetched it.
 *
 * Returns whether a build is now present on disk - not whether it covers the
 * ABI the caller needs, which is for readPluginBuild/pickCompatibleVersion to
 * decide once this has had a chance to run.
 */
export async function ensureRemotePluginBuild(): Promise<boolean> {
	if (lastAttempt && Date.now() - lastAttempt.at < RETRY_TTL_MS) {
		return lastAttempt.ok;
	}

	const ok = await downloadLatestBuild();
	lastAttempt = { at: Date.now(), ok };
	return ok;
}

async function downloadLatestBuild(): Promise<boolean> {
	try {
		const releaseRes = await fetch(`https://api.github.com/repos/${GITHUB_REPO}/releases/latest`, {
			signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
			headers: {
				Accept: 'application/vnd.github+json',
				'User-Agent': 'Cinephage-JellyfinPlugin'
			}
		});
		if (!releaseRes.ok) {
			logger.warn(
				{ status: releaseRes.status },
				'[JellyfinPluginRemoteBuild] could not fetch latest release metadata'
			);
			return false;
		}

		const release = (await releaseRes.json()) as { assets?: GithubReleaseAsset[] };
		const asset = release.assets?.find((item) => item.name === RELEASE_ASSET_NAME);
		if (!asset) {
			logger.warn('[JellyfinPluginRemoteBuild] latest release has no plugin build asset');
			return false;
		}

		const zipRes = await fetch(asset.browser_download_url, {
			signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
			headers: { 'User-Agent': 'Cinephage-JellyfinPlugin' }
		});
		if (!zipRes.ok) {
			logger.warn(
				{ status: zipRes.status },
				'[JellyfinPluginRemoteBuild] could not download plugin build asset'
			);
			return false;
		}
		const bytes = Buffer.from(await zipRes.arrayBuffer());

		// Extract next to the final location and rename into place, so a
		// half-extracted directory can never be read by readPluginBuild().
		const distDir = remotePluginDistDir();
		const staging = `${distDir}.download`;
		await rm(staging, { recursive: true, force: true });
		await mkdir(staging, { recursive: true });
		new AdmZip(bytes).extractAllTo(staging, true);

		await rm(distDir, { recursive: true, force: true });
		await mkdir(dirname(distDir), { recursive: true });
		await rename(staging, distDir);

		logger.info(
			{ bytes: bytes.length },
			'[JellyfinPluginRemoteBuild] downloaded and cached the Jellyfin plugin build'
		);
		return true;
	} catch (err) {
		logger.warn(
			{ err: err instanceof Error ? err.message : String(err) },
			'[JellyfinPluginRemoteBuild] download failed'
		);
		return false;
	}
}

/** Test-only: clears the retry/backoff cache between tests. */
export function resetRemotePluginBuildCache(): void {
	lastAttempt = null;
}

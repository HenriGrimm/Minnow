/**
 * Which Splash release Minnow installs, and where releases come from.
 *
 * The pin is the release Minnow was tested with. A newer release reaches a user
 * through Settings → Updates, not through this file: it has to match GitHub's
 * digest and its own checksum file, and then pass the contract check in
 * runtime.js, before it replaces the installed one.
 */

export const SPLASH_REPO = 'incoai/splash';

export const SPLASH_PIN = Object.freeze({
  version: '1.9.1',
  asset: 'splash-1.9.1-arm64-macos26.tar.gz',
  sizeBytes: 126_209_372,
  /** Unpacked size, for the disk check before a download. */
  installedBytes: 405_000_000,
  sha256: '67166819ab453bf2ffa222d77ff50bfbe1e08e7b7c54a100a3606fe1c158df94',
  commit: '4250b8664936b2cfb21d556bea517c9dfe1961a8',
});

/**
 * What the README of the pinned release asks for. Used only to decide whether to
 * offer Splash before anything is installed; the engine's own `device-check`
 * decides once it is.
 */
export const SPLASH_REQUIREMENTS = Object.freeze({ macos: [26, 4], appleSilicon: 3 });

const VERSION = /^(\d+)\.(\d+)\.(\d+)$/;

/** @param {unknown} version */
export function isSplashVersion(version) {
  return typeof version === 'string' && VERSION.test(version);
}

/** @param {string} a @param {string} b */
export function compareSplashVersions(a, b) {
  const left = a.split('.').map(Number);
  const right = b.split('.').map(Number);
  for (let i = 0; i < 3; i += 1) {
    if (left[i] !== right[i]) return left[i] < right[i] ? -1 : 1;
  }
  return 0;
}

/** Upstream keeps its embedding interface stable within one major version only. */
export function isCompatibleSplashUpgrade(from, to) {
  return isSplashVersion(from) && isSplashVersion(to)
    && from.split('.')[0] === to.split('.')[0]
    && compareSplashVersions(from, to) < 0;
}

/** @param {string} version */
export function splashAssetName(version) {
  return `splash-${version}-arm64-macos26.tar.gz`;
}

/** @param {string} version @param {string} asset */
export function splashAssetUrl(version, asset) {
  return `https://github.com/${SPLASH_REPO}/releases/download/${version}/${asset}`;
}

const headers = () => ({ Accept: 'application/vnd.github+json', 'User-Agent': 'minnow-splash-runtime' });

/**
 * Newest published release that ships the runtime archive, or null.
 * @param {typeof fetch} [request]
 */
export async function fetchLatestSplashVersion(request = fetch) {
  const res = await request(`https://api.github.com/repos/${SPLASH_REPO}/releases?per_page=10`, {
    headers: headers(), signal: AbortSignal.timeout(8_000),
  });
  if (!res.ok) throw new Error('Release feed unavailable');
  const versions = (await res.json())
    .filter((row) => !row.draft && !row.prerelease && isSplashVersion(row.tag_name)
      && row.assets?.some((asset) => asset.name === splashAssetName(row.tag_name)))
    .map((row) => row.tag_name)
    .sort(compareSplashVersions);
  return versions.at(-1) ?? null;
}

/**
 * Where to download a version and the SHA-256 it must have. The pinned release's
 * digest ships with Minnow. Any other must carry one from the GitHub API that
 * agrees with the release's own checksum file.
 * @param {string} version
 * @param {typeof fetch} [request]
 */
export async function resolveSplashRelease(version, request = fetch) {
  if (!isSplashVersion(version)) throw new Error('Invalid Splash version');
  const asset = splashAssetName(version);
  const url = splashAssetUrl(version, asset);
  if (version === SPLASH_PIN.version) {
    return { version, asset, url, sizeBytes: SPLASH_PIN.sizeBytes, sha256: SPLASH_PIN.sha256, commit: SPLASH_PIN.commit };
  }
  const res = await request(`https://api.github.com/repos/${SPLASH_REPO}/releases/tags/${version}`, {
    headers: headers(), signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`Could not read the Splash ${version} release (HTTP ${res.status}).`);
  const row = (await res.json()).assets?.find((entry) => entry.name === asset);
  const digest = /^sha256:([0-9a-f]{64})$/i.exec(row?.digest ?? '')?.[1]?.toLowerCase();
  if (!row || !digest) throw new Error(`Splash ${version} has no verifiable download for this Mac.`);
  const sums = await request(`${url}.sha256`, {
    headers: { 'User-Agent': 'minnow-splash-runtime' }, signal: AbortSignal.timeout(15_000),
  });
  const published = sums.ok ? /[0-9a-f]{64}/i.exec(await sums.text())?.[0]?.toLowerCase() : null;
  if (published !== digest) throw new Error(`The checksums published for Splash ${version} do not agree. Nothing was installed.`);
  return { version, asset, url, sizeBytes: Number(row.size) || 0, sha256: digest, commit: null };
}

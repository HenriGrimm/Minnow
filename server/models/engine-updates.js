import { ENGINE_LABELS } from '../../src/models/engine-ids.mjs';
import { getInstallStatus, isMlxSupported, MLX_LM_VERSION, MLX_VLM_VERSION } from '../servers/mlx-lm.js';
import { installServer } from '../servers/manager.js';
import {
  ensureLlamaServer, getManagedLlamaRoot, isLlamaRuntimeInstallable, LLAMA_CPP_RELEASE_TAG,
  readManagedLlamaMeta, resolveUpstreamLlamaServer,
} from './llama-runtime.js';
import { githubReleaseHeaders, resolveLlamaAssets } from './llama-variant.js';
import { withModelArtifactAccess } from './artifact-access.js';
import { listServes } from './serve.js';
import { fetchLatestSplashVersion, isCompatibleSplashUpgrade, SPLASH_PIN } from './splash/release.js';
import { getSplashStatus, installSplash } from './splash/runtime.js';

const kinds = ['splash', 'mlx-lm', 'mlx-vlm', 'llama-cpp'];
const releaseVersion = /^\d+\.\d+\.\d+$/;
const buildTag = /^b\d+$/;

export function engineUpdateState(kind, installed, latest) {
  const valid = kind === 'llama-cpp' ? buildTag : releaseVersion;
  if (typeof installed !== 'string' || typeof latest !== 'string' || !valid.test(installed) || !valid.test(latest)) return 'unavailable';
  const parts = version => version.replace(/^b/, '').split('.').map(Number);
  const current = parts(installed);
  const target = parts(latest);
  for (let i = 0; i < target.length; i++) {
    if (current[i] !== target[i]) return current[i] < target[i] ? 'available' : 'current';
  }
  return 'current';
}

async function detect(kind) {
  if (kind === 'splash') {
    const status = await getSplashStatus();
    return status.installed ? { version: status.version } : null;
  }
  if ((kind === 'mlx-lm' || kind === 'mlx-vlm') && isMlxSupported()) {
    const status = await getInstallStatus(kind);
    if (status.installed) return { version: status.version };
  }
  if (kind === 'llama-cpp' && isLlamaRuntimeInstallable()) {
    const meta = await readManagedLlamaMeta();
    if (meta && (await resolveUpstreamLlamaServer()).source === 'managed') {
      return { version: String(meta.version ?? '').replace(/^(\d+)$/, 'b$1'), variant: meta.variant };
    }
  }
  return null;
}

async function latestRelease(request, kind, installation) {
  const get = async (url, headers) => {
    const res = await request(url, { headers, signal: AbortSignal.timeout(8_000) });
    if (!res.ok) throw new Error('Release feed unavailable');
    return res;
  };
  if (kind === 'splash') {
    // A new major version may change the interface Minnow drives, so it waits for a Minnow release.
    const latest = await fetchLatestSplashVersion(request);
    return latest && (latest === installation.version || isCompatibleSplashUpgrade(installation.version, latest)) ? latest : installation.version;
  }
  if (kind === 'llama-cpp') {
    // The /latest endpoint can be a different series. Track the same b builds
    // as Models → Engine, only when the current host and variant have assets.
    const res = await get('https://api.github.com/repos/ggml-org/llama.cpp/releases?per_page=5', githubReleaseHeaders());
    for (const release of await res.json()) {
      const tag = release.tag_name;
      if (release.draft || typeof tag !== 'string' || !buildTag.test(tag)) continue;
      try {
        const { mainZip } = resolveLlamaAssets({ variant: installation.variant, tag, assets: release.assets });
        if (mainZip.startsWith(`llama-${tag}-bin-`)) return tag;
      } catch { /* A build may still be uploading its platform archives. */ }
    }
    return null;
  }
  const res = await get(`https://pypi.org/pypi/${kind}/json`);
  const { info } = await res.json();
  return !info?.yanked && typeof info?.version === 'string' && releaseVersion.test(info.version) ? info.version : null;
}

async function install(kind, version, installation) {
  if (kind === 'splash') {
    await assertNoSplashModels();
    // Its digest, its checksum file and the contract check all have to pass before it is used.
    return installSplash({ version });
  }
  if (kind === 'mlx-vlm') return installServer('mlx-lm', { backend: kind, version });
  if (kind === 'mlx-lm') return installServer(kind, version);
  return withModelArtifactAccess([getManagedLlamaRoot()], true, async () => {
    if ((await listServes()).some(row => row.runtime === kind && ['starting', 'running', 'unhealthy'].includes(row.status))) {
      throw new Error('Eject llama.cpp models before updating.');
    }
    await ensureLlamaServer({ reinstall: true, tag: version, variant: installation.variant });
  });
}

/** A running model reads its runtime's files, so they are not replaced under it. */
export async function assertNoSplashModels() {
  if ((await listServes()).some((row) => row.runtime === 'splash' && ['starting', 'running', 'unhealthy'].includes(row.status))) {
    throw new Error('Eject Splash models before changing the runtime.');
  }
}

export function createEngineUpdates(deps = {}) {
  const probe = deps.detect ?? detect;
  const feeds = new Map();
  const running = new Map();
  let checking;

  async function inspect(kind, force) {
    const installation = await probe(kind);
    if (!installation) return null;
    const key = [kind, installation.variant].join('/');
    let feed = feeds.get(key);
    if (force || !feed || Date.now() >= feed.expiresAt) {
      const version = await latestRelease(deps.fetch ?? fetch, kind, installation).catch(() => null);
      feed = { version, expiresAt: Date.now() + (version ? 4 * 60 : 5) * 60_000 };
      feeds.set(key, feed);
    }
    const installedVersion = installation.version;
    const pin = { splash: SPLASH_PIN.version, 'mlx-lm': MLX_LM_VERSION, 'llama-cpp': LLAMA_CPP_RELEASE_TAG, 'mlx-vlm': MLX_VLM_VERSION }[kind];
    // An offline check can still offer a known upgrade, never a false "current".
    const latestVersion = pin && engineUpdateState(kind, installedVersion, pin) === 'available'
      && engineUpdateState(kind, pin, feed.version) !== 'available' ? pin : feed.version;
    const item = { kind, label: kind === 'mlx-vlm' ? 'MLX-VLM' : ENGINE_LABELS[kind], installedVersion, latestVersion,
      state: engineUpdateState(kind, installedVersion, latestVersion) };
    return { item, installation };
  }

  async function check(force = false) {
    checking ??= Promise.all(kinds.map(async kind => (await inspect(kind, force))?.item))
      .finally(() => { checking = undefined; });
    const engines = (await checking).filter(Boolean);
    return { engines, installing: [...running.keys()], checkedAt: Date.now() };
  }

  async function apply(kind) {
    const row = await inspect(kind, false);
    if (row?.item.state !== 'available') throw new Error('No engine update is available. Check for updates again.');
    const target = row.item.latestVersion;
    await (deps.install ?? install)(kind, target, row.installation);
    const after = await probe(kind);
    if (after?.version !== target) throw new Error('Could not verify the updated engine. Check for updates again.');
    return { installedVersion: after.version };
  }

  async function update(kind) {
    if (!kinds.includes(kind)) throw new Error('Minnow does not manage this engine.');
    if (!running.has(kind)) running.set(kind, apply(kind).finally(() => running.delete(kind)));
    return running.get(kind);
  }
  return { check, update };
}

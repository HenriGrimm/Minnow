import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ensureHfHubCacheDir, resolveHfHubCacheDir } from '../models/cached.js';
import { resolveHfTokenAsync } from '../models/hf-client.js';
import {
  getServerDir,
  getServerMetaPath,
  getServerVenvDir,
} from './paths.js';
import { createVenv, isVenvHealthy, pipInstall, runProcess, venvPythonExe } from './provisioner.js';
import { stageRuntime } from './staged-install.js';
import { ensureStandalonePython } from './searxng.js';

const SERVER_ID = 'mlx-lm';
export const MLX_VLM_VERSION = '0.8.5';

// MLX-VLM defaults to wildcard CORS and exposes management endpoints.
// Only the two OpenAI routes used by Minnow are needed on this listener.
const vlmLauncher = `
from mlx_vlm import server
from starlette.middleware.cors import CORSMiddleware
from starlette.responses import Response

app = server.app
async def local_api(scope, receive, send):
    if scope["type"] == "websocket":
        return await send({"type": "websocket.close", "code": 1008})
    if scope["type"] == "http" and scope["path"] not in ("/v1/models", "/v1/chat/completions"):
        return await Response(status_code=404)(scope, receive, send)
    return await app(scope, receive, send)
server.app = local_api
app.user_middleware[:] = [m for m in app.user_middleware if m.cls is not CORSMiddleware]
app.add_middleware(CORSMiddleware, allow_origins=["http://127.0.0.1"], allow_methods=["GET","POST"], allow_headers=["Content-Type"])
server.main()
`;

export function buildVlmServerArgs(port) {
  return ['-c', vlmLauncher, '--host', '127.0.0.1', '--port', String(port)];
}

export const MLX_LM_VERSION = '0.32.2';

export const MLX_UNSUPPORTED_MESSAGE =
  'MLX runs only on Apple Silicon Macs (macOS 14 or later). Use GGUF weights with llama.cpp on this machine.';

export function isMlxSupported() {
  if (process.platform !== 'darwin' || process.arch !== 'arm64') return false;
  const major = Number.parseInt(os.release().split('.')[0] ?? '', 10);
  return Number.isFinite(major) && major >= 23;
}

/** @returns {Promise<Record<string, unknown> | null>} */
async function readMeta(id) {
  try {
    return JSON.parse(await fsp.readFile(getServerMetaPath(id), 'utf8'));
  } catch {
    return null;
  }
}

/** @param {string} root */
async function dirSizeBytes(root) {
  let total = 0;
  /** @param {string} dir */
  async function walk(dir) {
    let entries;
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) await walk(full);
      else if (ent.isFile()) {
        try {
          total += (await fsp.stat(full)).size;
        } catch {
        }
      }
    }
  }
  await walk(root);
  return total;
}

/**
 * @param {(message: string) => void} [onProgress]
 * @param {string | {backend: 'mlx-vlm', version?: string}} [update]
 */
export async function provision(onProgress, update) {
  const vlm = update?.backend === 'mlx-vlm';
  const id = vlm ? 'mlx-vlm' : SERVER_ID;
  const version = vlm ? update.version ?? MLX_VLM_VERSION : update ?? MLX_LM_VERSION;
  if (!isMlxSupported()) throw new Error(MLX_UNSUPPORTED_MESSAGE);
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error('Invalid MLX package version');
  onProgress?.('Ensuring Python runtime');
  const pythonExe = await ensureStandalonePython(onProgress);
  return stageRuntime(getServerDir(id), async (dir) => {
    const venv = path.join(dir, 'venv');
    await createVenv(pythonExe, venv);
    const python = venvPythonExe(venv);
    onProgress?.(`Installing ${id} ${version} (this pulls transformers and mlx)`);
    await pipInstall(python, `${id}==${version}`, onProgress);
    onProgress?.('Verifying MLX');
    const args = vlm ? [...buildVlmServerArgs(8087), '--help'] : ['-m', 'mlx_lm.server', '--help'];
    const { stdout } = await runProcess(python, args, { timeout: 60_000 });
    if (!stdout.includes(vlm ? '--host' : '--allowed-origins')) throw new Error(`This ${id} server is incompatible with Minnow.`);
    // pip and venv embed absolute paths in launchers and activation scripts.
    const bin = path.join(venv, 'bin');
    for (const entry of await fsp.readdir(bin, { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const file = path.join(bin, entry.name);
      if ((await fsp.stat(file)).size > 128 * 1024) continue;
      const script = await fsp.readFile(file, 'utf8');
      if (script.includes(venv) && !script.includes('\0')) {
        await fsp.writeFile(file, script.replaceAll(venv, () => getServerVenvDir(id)));
      }
    }
    const sizeBytes = await dirSizeBytes(venv);
    const meta = { kind: 'python-venv', version, sizeBytes, installedAt: new Date().toISOString() };
    await fsp.writeFile(path.join(dir, 'meta.json'), JSON.stringify(meta, null, 2) + '\n');
    return { version, sizeBytes };
  });
}

export async function getInstallStatus(backend = SERVER_ID) {
  const id = backend === 'mlx-vlm' ? backend : SERVER_ID;
  const meta = await readMeta(id);
  const venvDir = getServerVenvDir(id);
  const installed = Boolean(meta?.installedAt) && (await isVenvHealthy(venvDir));
  const supported = isMlxSupported();
  const reason = supported ? null : MLX_UNSUPPORTED_MESSAGE;
  if (!installed) {
    return {
      installed: false,
      version: null,
      sizeBytes: 0,
      supported,
      installable: supported,
      reason,
    };
  }
  return {
    installed: true,
    version: typeof meta?.version === 'string' ? meta.version : null,
    sizeBytes: typeof meta?.sizeBytes === 'number' ? meta.sizeBytes : 0,
    supported,
    installable: supported,
    reason,
  };
}

/**
 * @param {number} port
 * @returns {string[]}
 */
export function buildMlxServerArgs(port) {
  return [
    '-m',
    'mlx_lm.server',
    '--host',
    '127.0.0.1',
    '--port',
    String(port),
    '--allowed-origins',
    'http://127.0.0.1',
  ];
}

/**
 * @returns {Promise<Record<string, string>>}
 */
export async function buildMlxServerEnv() {
  /** @type {Record<string, string>} */
  const env = {};
  const hubCache = await ensureHfHubCacheDir(resolveHfHubCacheDir());
  env.HF_HUB_CACHE = hubCache;
  env.HUGGINGFACE_HUB_CACHE = hubCache;
  if (process.env.HF_HOME) env.HF_HOME = process.env.HF_HOME;
  const token = await resolveHfTokenAsync().catch(() => '');
  if (token) env.HF_TOKEN = token;
  return env;
}

/**
 * @param {number} port
 * @param {string} [backend]
 * @returns {Promise<{ command: string, args: string[], env: Record<string, string>, cwd: string }>}
 */
export async function getSpawnSpec(port, backend = SERVER_ID) {
  const vlm = backend === 'mlx-vlm';
  const id = vlm ? backend : SERVER_ID;
  if (!isMlxSupported()) {
    throw new Error(MLX_UNSUPPORTED_MESSAGE);
  }
  const venvDir = getServerVenvDir(id);
  if (!(await isVenvHealthy(venvDir))) {
    throw new Error(
      'The mlx-lm virtual environment is corrupted (missing pyvenv.cfg). Reinstall from Models → Engine.',
    );
  }

  const env = vlm ? {} : await buildMlxServerEnv();
  if (vlm) {
    // Requests always name a local snapshot, never download remote model code.
    env.HF_HUB_OFFLINE = '1';
    env.HF_TOKEN = '';
  }
  return {
    command: venvPythonExe(venvDir),
    args: vlm ? buildVlmServerArgs(port) : buildMlxServerArgs(port),
    cwd: getServerDir(id),
    env,
  };
}

export async function uninstall() {
  await fsp.rm(getServerDir('mlx-vlm'), { recursive: true, force: true });
  await fsp.rm(getServerDir(SERVER_ID), { recursive: true, force: true });
  return { ok: true };
}

export async function getExtendedStatus() {
  const status = await getInstallStatus();
  const venvDir = getServerVenvDir(SERVER_ID);
  return {
    ...status,
    venvPath: fs.existsSync(venvDir) ? venvDir : null,
  };
}

export { SERVER_ID };

/**
 * llama.cpp fork builds — cmake argv, CUDA arch detection, progress parsing, host support.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';
import {
  applySourcePatches,
  buildCmakeArgs,
  checkForkSupport,
  findNvcc,
  parseBuildProgress,
  parseComputeCaps,
} from '../../server/models/llama-fork-build.js';
import { normalizeCustomFork } from '../../server/models/llama-forks-catalog.js';

/** An approved CUDA fork with the host-specific fixes only approved forks may carry. */
const approvedCuda = {
  id: 'approved-cuda',
  label: 'Approved CUDA fork',
  origin: 'approved',
  source: 'github',
  repo: 'example/llama-cuda',
  pinnedSha: '0'.repeat(40),
  backend: 'cuda',
  minCudaSm: 86,
  cmakeFlags: [],
  platformCmakeFlags: {
    win32: ['-DCMAKE_C_FLAGS=/DWIN32 /D_WINDOWS /D_USE_MATH_DEFINES'],
  },
  sourcePatches: {
    win32: [
      {
        file: 'ggml/src/ggml-cpu/ops.cpp',
        why: 'C global declared from C++ without extern "C"',
        edits: [
          {
            find: '#include "ops.h"\n',
            replace: '#include "ops.h"\n\nextern "C" int fork_group_size;\n',
          },
          { find: '        extern int fork_group_size;\n', replace: '' },
        ],
      },
    ],
  },
};

describe('CUDA toolkit discovery', () => {
  async function fixture(t) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'minnow-cuda-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const binary = process.platform === 'win32' ? 'nvcc.exe' : 'nvcc';
    async function toolkit(name, complete = true) {
      const dir = path.join(root, name);
      await fs.mkdir(path.join(dir, 'bin'), { recursive: true });
      const nvcc = path.join(dir, 'bin', binary);
      if (complete) await fs.writeFile(nvcc, 'fixture');
      return { dir, nvcc };
    }
    return { root, toolkit, opts: { env: {}, roots: [root], lookup: async () => null } };
  }

  test('finds installed versions with no CUDA environment or PATH, newest complete first', async (t) => {
    const { toolkit, opts } = await fixture(t);
    const prefix = process.platform === 'win32' ? 'v' : 'cuda-';
    await toolkit(`${prefix}12.9`);
    const newest = await toolkit(`${prefix}13.4`);
    await toolkit(`${prefix}14.0`, false);
    assert.equal(await findNvcc(opts), newest.nvcc);
  });

  test('honors explicit CUDA_PATH and CUDA_HOME before PATH or newer installs', async (t) => {
    const { toolkit, opts } = await fixture(t);
    const selected = await toolkit('custom');
    const other = await toolkit('other');
    const lookup = async () => other.nvcc;
    assert.equal(await findNvcc({ ...opts, env: { CUDA_PATH: selected.dir }, lookup }), selected.nvcc);
    assert.equal(await findNvcc({ ...opts, env: { CUDA_HOME: selected.dir }, lookup }), selected.nvcc);
  });

  test('falls through stale CUDA_PATH to PATH or versioned variables', async (t) => {
    const { toolkit, opts } = await fixture(t);
    const selected = await toolkit('custom');
    const env = { CUDA_PATH: 'missing', CUDA_PATH_V13_4: selected.dir };
    assert.equal(await findNvcc({ ...opts, env }), selected.nvcc);
    assert.equal(await findNvcc({ ...opts, env: { CUDA_PATH: 'missing' }, lookup: async () => selected.nvcc }), selected.nvcc);
  });

  test('an empty installation folder is still missing the compiler', async (t) => {
    const { toolkit, opts } = await fixture(t);
    await toolkit(process.platform === 'win32' ? 'v13.4' : 'cuda-13.4', false);
    assert.equal(await findNvcc(opts), null);
  });
});

describe('cmake arguments', () => {
  test('passes the detected toolkit and compiler to CMake, including Windows paths with spaces', () => {
    const nvcc = 'C:\\Program Files\\NVIDIA GPU Computing Toolkit\\CUDA\\v13.4\\bin\\nvcc.exe';
    const opts = { sourceDir: 's', buildDir: 'b', platform: 'win32', nvcc };
    const args = buildCmakeArgs(approvedCuda, opts).configure;
    assert.ok(args.includes(`-DCMAKE_CUDA_COMPILER=${nvcc}`));
    assert.ok(args.includes('-DCUDAToolkit_ROOT=C:\\Program Files\\NVIDIA GPU Computing Toolkit\\CUDA\\v13.4'));
    const custom = { ...approvedCuda, cmakeFlags: ['-DCUDAToolkit_ROOT=custom', '-DCMAKE_CUDA_COMPILER=custom-nvcc'] };
    const overrides = buildCmakeArgs(custom, opts).configure;
    assert.deepEqual(overrides.filter((a) => a.startsWith('-DCUDAToolkit_ROOT=')), ['-DCUDAToolkit_ROOT=custom']);
    assert.deepEqual(overrides.filter((a) => a.startsWith('-DCMAKE_CUDA_COMPILER=')), ['-DCMAKE_CUDA_COMPILER=custom-nvcc']);
  });

  test('CUDA fork gets the backend flag, the detected arch and a lean release build', () => {
    const { configure, build } = buildCmakeArgs(approvedCuda, {
      sourceDir: 'src',
      buildDir: 'build',
      computeCaps: ['86', '120'],
      jobs: 8,
    });
    assert.deepEqual(configure.slice(0, 4), ['-S', 'src', '-B', 'build']);
    assert.ok(configure.includes('-DGGML_CUDA=ON'));
    assert.ok(configure.includes('-DCMAKE_CUDA_ARCHITECTURES=86;120'));
    assert.ok(configure.includes('-DLLAMA_CURL=OFF'));
    assert.ok(configure.includes('-DLLAMA_BUILD_TESTS=OFF'));
    // Multi-config generators (Visual Studio) need --config; single-config ones ignore it.
    assert.deepEqual(build, [
      '--build',
      'build',
      '--config',
      'Release',
      '--target',
      'llama-server',
      '--parallel',
      '8',
    ]);
  });

  test('falls back to native CUDA arch when nvidia-smi reported none', () => {
    const { configure } = buildCmakeArgs(approvedCuda, { sourceDir: 's', buildDir: 'b', computeCaps: [] });
    assert.ok(configure.includes('-DCMAKE_CUDA_ARCHITECTURES=native'));
  });

  test('user flags win over the defaults', () => {
    const fork = normalizeCustomFork({
      label: 'x',
      repo: 'a/b',
      backend: 'cuda',
      cmakeFlags: '-DCMAKE_CUDA_ARCHITECTURES=89 -DLLAMA_CURL=ON -DGGML_CUDA=OFF',
    });
    const { configure } = buildCmakeArgs(fork, { sourceDir: 's', buildDir: 'b', computeCaps: ['86'] });
    assert.ok(configure.includes('-DCMAKE_CUDA_ARCHITECTURES=89'));
    assert.ok(!configure.includes('-DCMAKE_CUDA_ARCHITECTURES=86'));
    assert.ok(configure.includes('-DLLAMA_CURL=ON'));
    assert.ok(!configure.includes('-DLLAMA_CURL=OFF'));
    assert.ok(!configure.includes('-DGGML_CUDA=ON'));
  });

  test('a CPU fork adds no backend flag and no CUDA arch', () => {
    const fork = normalizeCustomFork({ label: 'cpu', repo: 'a/b', backend: 'cpu' });
    const { configure } = buildCmakeArgs(fork, { sourceDir: 's', buildDir: 'b' });
    assert.ok(!configure.some((f) => f.startsWith('-DGGML_CUDA') || f.startsWith('-DCMAKE_CUDA')));
  });
});

describe('Windows fixes for approved forks', () => {
  test('MSVC gets _USE_MATH_DEFINES on Windows only', () => {
    const win = buildCmakeArgs(approvedCuda, { sourceDir: 's', buildDir: 'b', platform: 'win32' }).configure;
    const linux = buildCmakeArgs(approvedCuda, { sourceDir: 's', buildDir: 'b', platform: 'linux' }).configure;
    assert.ok(win.some((f) => f.startsWith('-DCMAKE_C_FLAGS=') && f.includes('/D_USE_MATH_DEFINES')));
    assert.ok(!linux.some((f) => f.startsWith('-DCMAKE_C_FLAGS=')));
  });

  test('source patches apply once and skip when the text has moved', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'minnow-fork-patch-'));
    try {
      const file = path.join(dir, 'ggml', 'src', 'ggml-cpu', 'ops.cpp');
      await fs.mkdir(path.dirname(file), { recursive: true });
      // CRLF on disk, as a Windows checkout would have it.
      await fs.writeFile(
        file,
        '#include "ops.h"\r\n\r\nvoid f() {\r\n        extern int fork_group_size;\r\n}\r\n',
      );
      const logs = [];
      await applySourcePatches(approvedCuda, dir, (t) => logs.push(t), 'win32');
      const patched = await fs.readFile(file, 'utf8');
      // `extern "C"` is only legal at file scope: the local declaration moves up there.
      assert.match(patched, /^#include "ops.h"\r\n\r\nextern "C" int fork_group_size;\r\n/);
      assert.doesNotMatch(patched, /^\s+extern int fork_group_size;/m);
      assert.ok(!/[^\r]\n/.test(patched), 'line endings stay CRLF');
      assert.match(logs.join('\n'), /patched ggml\/src\/ggml-cpu\/ops.cpp/);

      // Already fixed (e.g. building the branch head): logged, not an error.
      await applySourcePatches(approvedCuda, dir, (t) => logs.push(t), 'win32');
      assert.match(logs.at(-1), /text not found/);

      // Other hosts and custom forks never get patched.
      const before = await fs.readFile(file, 'utf8');
      await applySourcePatches(approvedCuda, dir, () => {}, 'linux');
      await applySourcePatches({ ...approvedCuda, origin: 'custom' }, dir, () => {}, 'win32');
      assert.equal(await fs.readFile(file, 'utf8'), before);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

describe('build progress and GPU probes', () => {
  test('reads Makefile and Ninja progress', () => {
    assert.equal(parseBuildProgress('[ 45%] Building CXX object common/arg.cpp.o'), 45);
    assert.equal(parseBuildProgress('[12/48] Building CUDA object fattn.cu.o'), 25);
    assert.equal(parseBuildProgress('  ggml.vcxproj -> ggml.lib'), null);
  });

  test('compute caps are deduplicated and sorted', () => {
    assert.deepEqual(parseComputeCaps('12.0\r\n8.6\n8.6\nnot a cap\n'), ['86', '120']);
  });

  test('a fork with minCudaSm 86 needs an SM 8.6+ NVIDIA GPU', async () => {
    if (process.platform === 'darwin') {
      const r = await checkForkSupport(approvedCuda, { computeCaps: [] });
      assert.equal(r.supported, false);
      return;
    }
    assert.equal((await checkForkSupport(approvedCuda, { computeCaps: [] })).supported, false);
    const old = await checkForkSupport(approvedCuda, { computeCaps: ['75'] });
    assert.equal(old.supported, false);
    assert.match(old.reason ?? '', /8\.6/);
    assert.equal((await checkForkSupport(approvedCuda, { computeCaps: ['75', '89'] })).supported, true);
  });
});

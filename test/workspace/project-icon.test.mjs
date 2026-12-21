import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { readWorkspaceProjectIcon } from '../../server/workspace/project-icon.js';

const SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"><path d="M0 0h1v1H0z"/></svg>';
const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
const ICO = Buffer.from('00000100010010100000', 'hex');
const svgUrl = (svg = SVG) => `data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}`;

describe('readWorkspaceProjectIcon', () => {
  let base;
  before(async () => { base = await fs.mkdtemp(path.join(os.tmpdir(), 'minnow-project-icon-')); });
  after(async () => { await fs.rm(base, { recursive: true, force: true }); });

  async function project(name, files) {
    const root = path.join(base, name);
    for (const [relative, content] of Object.entries(files)) {
      await fs.mkdir(path.dirname(path.join(root, relative)), { recursive: true });
      await fs.writeFile(path.join(root, relative), content);
    }
    await fs.mkdir(root, { recursive: true });
    return root;
  }

  test('reads an inline data: favicon from a single-file page', async () => {
    const root = await project('inline', {
      'index.html': `<link rel="icon" href="data:image/svg+xml,${encodeURIComponent(SVG).replace(/%20/g, ' ')}">`,
    });
    assert.equal(await readWorkspaceProjectIcon(root), svgUrl());
  });

  test('ignores the empty data:, favicon used to silence browser requests', async () => {
    const root = await project('empty-inline', { 'index.html': '<link rel="icon" href="data:,">' });
    assert.equal(await readWorkspaceProjectIcon(root), undefined);
  });

  test('prefers a Next.js icon.svg over favicon.ico', async () => {
    const root = await project('next', { 'src/app/favicon.ico': ICO, 'src/app/icon.svg': SVG });
    assert.equal(await readWorkspaceProjectIcon(root), svgUrl());
  });

  test('falls back to the best raster when no SVG exists', async () => {
    const root = await project('raster', { 'public/favicon.ico': ICO, 'public/apple-touch-icon.png': PNG });
    assert.equal(await readWorkspaceProjectIcon(root), `data:image/png;base64,${PNG.toString('base64')}`);
  });

  test('finds electron-builder icons in build/', async () => {
    const root = await project('electron', { 'package.json': '{}', 'build/icon.svg': SVG });
    assert.equal(await readWorkspaceProjectIcon(root), svgUrl());
  });

  test('finds the app inside nested frontend and monorepo folders', async () => {
    const nested = await project('nested', {
      'frontend/app/index.html': '<link rel="icon" type="image/svg+xml" href="/favicon.svg" />',
      'frontend/app/public/favicon.svg': SVG,
    });
    assert.equal(await readWorkspaceProjectIcon(nested), svgUrl());
    const mono = await project('mono', { 'apps/desktop/assets/icon.png': PNG });
    assert.equal(await readWorkspaceProjectIcon(mono), `data:image/png;base64,${PNG.toString('base64')}`);
  });

  test('reads the Godot project icon', async () => {
    const root = await project('godot', {
      'project.godot': '[application]\nconfig/name="Game"\nconfig/icon="res://art/game.svg"\n',
      'art/game.svg': SVG,
    });
    assert.equal(await readWorkspaceProjectIcon(root), svgUrl());
  });

  test('never reads outside the workspace', async () => {
    await fs.writeFile(path.join(base, 'outside.svg'), SVG);
    const root = await project('escape', {
      'index.html': '<link rel="icon" href="../outside.svg">',
      'project.godot': 'config/icon="res://../outside.svg"\n',
    });
    assert.equal(await readWorkspaceProjectIcon(root), undefined);
  });
});

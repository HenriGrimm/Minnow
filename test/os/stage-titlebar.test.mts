import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { Window } from 'happy-dom';
import { installHappyDomGlobals, teardownHappyDomAsync } from './dom-helpers.mts';
import { observeStageTitlebar } from '../../src/os/stage-titlebar.ts';

const settle = () => new Promise(resolve => setTimeout(resolve, 0));

describe('stage titlebar attributes', () => {
  let win: Window;
  beforeEach(() => {
    win = new Window({ url: 'http://localhost/' });
    installHappyDomGlobals(win);
  });
  afterEach(async () => {
    await teardownHappyDomAsync(win);
  });

  function shell() {
    document.body.innerHTML = `<div id="minnowOsRoot" class="mn-os"><div id="osStage" class="mn-os-stage">
      <div id="osAppsLayer"><div class="mn-os-app-layer mn-os-code-layer is-active"><div id="chatArea"></div></div>
      <main class="mn-os-app-layer issues-page"><header class="issues-header" data-app-titlebar></header></main></div>
      <div class="product-wiki hidden"><header data-app-titlebar></header></div></div></div>`;
    const root = document.getElementById('minnowOsRoot')!;
    const stage = document.getElementById('osStage')!;
    return { root, stage, stop: observeStageTitlebar(root, stage) };
  }

  it('reports a titlebar only while the active app or the open wiki shows one', async () => {
    const { root, stop } = shell();
    const [code, issues] = document.querySelectorAll('.mn-os-app-layer');
    assert.equal(root.hasAttribute('data-stage-titlebar'), false);
    assert.equal(root.hasAttribute('data-stage-has-titlebar'), true);
    code.classList.remove('is-active'); issues.classList.add('is-active');
    await settle();
    assert.equal(root.hasAttribute('data-stage-titlebar'), true);
    issues.querySelector('header')!.hidden = true;
    await settle();
    assert.equal(root.hasAttribute('data-stage-titlebar'), false);
    document.querySelector('.product-wiki')!.classList.remove('hidden');
    await settle();
    assert.equal(root.hasAttribute('data-stage-titlebar'), true);
    stop();
  });

  it('follows titlebars mounted after the app layer and ignores transcript inserts', async () => {
    const { root, stage, stop } = shell();
    const code = document.querySelector('.mn-os-code-layer')!;
    const header = document.createElement('div');
    code.prepend(header);
    await settle();
    header.dataset.appTitlebar = '';
    await settle();
    assert.equal(root.hasAttribute('data-stage-titlebar'), true);
    let searches = 0;
    const query = stage.querySelectorAll.bind(stage);
    stage.querySelectorAll = ((selector: string) => { searches++; return query(selector); }) as typeof stage.querySelectorAll;
    const transcript = document.getElementById('chatArea')!;
    for (let i = 0; i < 5; i++) { const p = document.createElement('p'); p.className = 'streamed'; transcript.append(p); }
    await settle();
    assert.equal(searches, 0);
    stop();
  });

  it('marks each app layer that holds a titlebar for its enter fade', async () => {
    const { stop } = shell();
    const [code, issues] = document.querySelectorAll('#osAppsLayer > .mn-os-app-layer');
    assert.equal(code.hasAttribute('data-layer-titlebar'), false);
    assert.equal(issues.hasAttribute('data-layer-titlebar'), true);
    issues.querySelector('header')!.hidden = true;
    await settle();
    assert.equal(issues.hasAttribute('data-layer-titlebar'), false, 'a hidden titlebar does not count');
    const brain = document.createElement('main');
    brain.className = 'mn-os-app-layer brain-page';
    brain.innerHTML = '<header class="code-map-bar" data-app-titlebar></header><header class="brain-page-header" data-app-titlebar></header>';
    document.getElementById('osAppsLayer')!.append(brain);
    await settle();
    assert.equal(brain.hasAttribute('data-layer-titlebar'), true);
    brain.classList.add('is-graph-canvas-bg');
    await settle();
    assert.equal(brain.hasAttribute('data-layer-titlebar'), false, 'graph canvas header and brain code-map bar do not count');
    stop();
  });
});

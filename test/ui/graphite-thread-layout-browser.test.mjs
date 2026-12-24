import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { discoverBrowser, launchBrowser } from '../../server/browser-driver/index.js';

test('Code and Automations lay out their chat transcripts', { timeout: 90_000 }, async t => {
  const browser = await discoverBrowser();
  if (!browser.available) return t.skip(browser.detail);
  const html = await readFile(new URL('../../index.html', import.meta.url), 'utf8');
  const jumpButton = html.match(/<button [^>]*id="chatJumpLatest"[^>]*>.*?<\/button>/)?.[0];
  assert.ok(jumpButton, 'Code transcript has a jump button');
  const scratch = await mkdtemp(path.join(os.tmpdir(), 'minnow-graphite-layout-'));
  const styles = await Promise.all([
    'tokens', 'scrollbars', 'global', 'code-chrome', 'input', 'chat-thread', 'messages', 'message-actions', 'mobile', 'thread-card', 'stats',
    'question-cards', 'tool-approval', 'shared-chat-host', 'graphite-context-surfaces', 'sidebar', 'sub-agent-drawer', 'mobile-app', 'automations',
  ].map(name => readFile(new URL(`../../src/styles/${name}.css`, import.meta.url), 'utf8')));
  // The app keeps the notices row's `data-notice`/`data-prompt` current; the fixture runs the same observer.
  const composerNotices = await build({
    entryPoints: [fileURLToPath(new URL('../../src/ui/composer-notices.ts', import.meta.url))],
    bundle: true, write: false, format: 'iife', globalName: 'composerNotices', platform: 'browser', target: 'chrome120',
  });
  const server = http.createServer((req, res) => {
    const sideOpen = new URL(req.url, 'http://localhost').searchParams.has('side');
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end(`<!doctype html><style>${styles.join('\n').replace("@import './chat-thread.css';", '').replace("@import './scrollbars.css';", '')}
      * { box-sizing: border-box; } body { margin: 0; }
      #mainColumn { display: flex; flex-direction: column; width: calc(100vw - 300px); margin-left: 292px; }
      #workspaceSplit[data-side-open] > #mainColumn { width: calc(100vw - 740px); }
    </style><main id="workspaceSplit" data-thread-header${sideOpen ? ' data-side-open' : ''}>
      <header id="graphiteThreadHeader"></header>
      <section id="mainColumn" class="main-column">
        <div class="chat-viewport">
        <div id="chatArea" class="chat-area chat-thread">
          <div class="msg assistant">A saved reply</div>
          <details class="sub-agent-group" open>
            <summary class="sub-agent-group__summary">2 agents · Complete</summary>
            <div class="sub-agent-group__body">
              <article class="sub-agent-card sub-agent-card--persistent"><div class="sub-agent-card__panel">Review layout</div></article>
              <article class="sub-agent-card sub-agent-card--persistent"><div class="sub-agent-card__panel">Review styles</div></article>
            </div>
          </details>
          <details class="msg agent-message">
            <summary><span class="agent-message__title">Message from Lead</span><span class="agent-message__preview">${'Own the change end to end. '.repeat(20)}</span><span class="agent-message__delivery">Received</span></summary>
          </details>
          <div class="msg user msg--has-actions">
            <div class="msg-bubble msg-bubble--user-parts"><div class="user-msg-text">continue</div></div>
            <button class="message-actions__trigger" aria-label="Message actions">⋮</button>
          </div>
          <div class="msg user msg--sending">
            <div class="msg-bubble msg-bubble--user-parts"><div class="user-msg-text">continue</div></div>
          </div>
          <div class="msg user msg--has-actions">
            <div class="msg-bubble msg-bubble--user-parts"><div class="user-msg-text">${'longword'.repeat(150)}</div></div>
            <button class="message-actions__trigger" aria-label="Message actions">⋮</button>
          </div>
        </div>
        <div class="chat-viewport-dock">${jumpButton.replace('chat-jump-latest hidden', 'chat-jump-latest')}</div>
        <div class="composer-notices">
          <div class="composer-run-status" hidden>Working</div>
          <section class="managed-chat-requests managed-chat-requests--docked" hidden>Waiting for interrupted work to stop…</section>
          <div id="toolApprovalHost" class="tool-approval-host" hidden>Allow this tool?</div>
          <div id="questionHost" class="question-host" hidden>Which option should I use?</div>
        </div>
        </div>
        <div class="input-bar">
          <div class="input-bar-composer"><div class="input-row"><div class="input-wrap input-wrap--inset-actions">
            <textarea id="msgInput" rows="1" placeholder="Message"></textarea>
          </div></div></div>
          <div class="input-bar-send-stack"><button class="send-btn" aria-label="Send message"></button></div>
        </div><button class="graphite-metrics-trigger">Metrics</button>
      </section>
      <section class="graphite-side-chat" style="width: 220px; min-height: 180px">
        <div class="graphite-chat-panel__scroll"></div>
        <form class="input-bar">
          <div class="input-bar-composer"><div class="input-row"><div class="input-wrap input-wrap--inset-actions">
            <textarea class="composer-textarea" rows="1" placeholder="Ask about this chat"></textarea>
          </div></div></div>
          <div class="input-bar-send-stack"><button class="send-btn" aria-label="Send message"></button></div>
        </form>
      </section>
    </main><script>${composerNotices.outputFiles[0].text}
      composerNotices.observeComposerNotices(document.querySelector('.composer-notices'));</script>`);
  });
  let session;
  t.after(async () => {
    await session?.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await rm(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const result = await launchBrowser({ executablePath: browser.executablePath,
    profileDir: path.join(scratch, 'profile'), allowedOriginPatterns: ['http://127.0.0.1:*'],
    // Open the window at the widest case: on macOS and Windows a metrics override
    // wider than the window kept laying out at the window's width.
    viewport: { width: 1728, height: 900 }, hardTimeoutMs: 80_000 });
  assert.ok(result.ok, result.detail);
  session = result.session;
  // Chrome on the macOS and Windows runners applies some style changes (container queries,
  // :has() siblings, class toggles) only at the next frame, even to a forced layout in a later
  // task. Let two frames pass before every evaluate, so each one reads settled layout.
  const evaluateNow = session.evaluate.bind(session);
  session.evaluate = async (expression, options) => {
    await evaluateNow('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))',
      { awaitPromise: true, timeoutMs: 5_000 });
    return evaluateNow(expression, options);
  };
  await session.navigate(`http://127.0.0.1:${server.address().port}/`);

  // On macOS and Windows the override lands a frame or two later.
  const settleViewport = width => session.evaluate(`new Promise(resolve => {
    const check = () => innerWidth === ${width} ? requestAnimationFrame(() => requestAnimationFrame(resolve)) : requestAnimationFrame(check);
    check();
  })`, { awaitPromise: true, timeoutMs: 5_000 });

  for (const [viewport, sideOpen, expected] of [[1440, false, 728], [1728, false, 821], [1440, true, 628], [1100, true, 328]]) {
    await session.client.send('Emulation.setDeviceMetricsOverride', { width: viewport, height: 900, mobile: false, deviceScaleFactor: 1 });
    await settleViewport(viewport);
    // Lay each width and side state out fresh. On the macOS and Windows runners'
    // Chrome a resize or a side-panel toggle followed by a forced layout kept some
    // boxes at the old container width (they read the same cqi custom property);
    // this test is about each state's layout, so the page loads in that state.
    await session.navigate(`http://127.0.0.1:${server.address().port}/${sideOpen ? '?side' : ''}`);
    const { composer, transcript, metrics, group, summary, cards, jump, agentMessage } = await session.evaluate(`(() => {
      const measure = selector => document.querySelector(selector).getBoundingClientRect().toJSON();
      // Measure the settled button: its entrance animation scales it, and a
      // mid-animation rect reads 31.9999 instead of 32 on a loaded machine.
      for (const animation of document.querySelector('.chat-jump-latest').getAnimations()) animation.finish();
      return {
        composer: measure('.input-bar'), transcript: measure('.msg'), metrics: measure('.graphite-metrics-trigger'),
        jump: measure('.chat-jump-latest'), agentMessage: measure('.agent-message'),
        group: measure('.sub-agent-group'), summary: measure('.sub-agent-group__summary'),
        cards: [...document.querySelectorAll('.sub-agent-card__panel')].map(card => card.getBoundingClientRect().toJSON()),
      };
    })()`);
    assert.ok(Math.abs(composer.width - expected) < 1, `${viewport}px, side ${sideOpen}: ${JSON.stringify(composer)}`);
    assert.equal(composer.width, transcript.width);
    assert.equal(composer.left, transcript.left);
    assert.ok(jump.width > jump.height, 'jump is a labelled pill');
    assert.equal(jump.height, 32);
    assert.ok(Math.abs((jump.left + jump.right) - (composer.left + composer.right)) <= 1, 'jump is centered on the composer');
    assert.equal(group.left, transcript.left, `sub-agent group aligns with messages at ${viewport}px`);
    assert.equal(group.right, transcript.right);
    // Wider than the column, it ran under the checklist beside it.
    assert.equal(agentMessage.left, transcript.left, `agent message aligns with messages at ${viewport}px`);
    assert.equal(agentMessage.right, transcript.right);
    assert.equal(summary.left, transcript.left);
    assert.equal(cards[0].left, transcript.left);
    assert.ok(cards.every(card => card.right <= transcript.right));
    if (expected === 328) assert.ok(cards[1].top >= cards[0].bottom);
    assert.ok(metrics.left >= composer.left && metrics.right <= composer.right);
  }
  assert.deepEqual(await session.evaluate(`(() => {
    const button = document.querySelector('#chatJumpLatest');
    return [button.getAttribute('aria-label'), button.textContent.trim(), Boolean(button.querySelector('.fi-rr-arrow-down[aria-hidden="true"]'))];
  })()`), ['Jump to latest messages', 'Jump to latest', true]);

  await session.client.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, mobile: false, deviceScaleFactor: 1 });
  await settleViewport(1440);
  await session.evaluate(`document.querySelector('#chatArea').insertAdjacentHTML('beforeend', \`
    <section class="chat-turn-changes">
      <div class="chat-turn-changes__header">
        <div class="chat-turn-changes__heading">
          <div class="chat-turn-changes__summary">
            <strong>Edited 1 file</strong>
            <div class="chat-turn-changes__counts"><span class="chat-turn-changes__add">+195</span><span class="chat-turn-changes__del">−17</span></div>
          </div>
          <span class="chat-turn-changes__branch"><span class="icon-svg" aria-hidden="true">⑂</span>backend/modularity-and-read-budget</span>
        </div>
        <div class="chat-turn-changes__controls" data-actions>
          <div class="chat-turn-changes__actions">
            <button class="chat-turn-changes__action"><span class="icon-svg" aria-hidden="true">⑂</span>Create PR</button>
            <button class="chat-turn-changes__action chat-turn-changes__action--primary"><span class="icon-svg" aria-hidden="true">◈</span>Commit</button>
          </div>
        </div>
      </div>
      <div class="chat-turn-changes__file">
        <span class="chat-turn-changes__file-icon" aria-hidden="true">▤</span>
        <button class="chat-turn-changes__path">documentation/plans/<span class="chat-turn-changes__base">coltiva-repository-split.md</span></button>
        <span class="chat-turn-changes__counts"><span class="chat-turn-changes__add">+195</span><span class="chat-turn-changes__del">−17</span></span>
        <span class="chat-turn-changes__file-chevron" aria-hidden="true">›</span>
      </div>
      <div class="chat-turn-changes__plan-bar">
        <div class="chat-turn-changes__plan-label"><span class="icon-svg" aria-hidden="true">▤</span><span class="chat-turn-changes__plan-kicker">Plan ready</span><span class="chat-turn-changes__plan-name">coltiva-repository-split.md</span></div>
        <div class="chat-turn-changes__plan-actions">
          <button class="chat-turn-changes__action">Open plan</button>
          <button class="chat-turn-changes__action" hidden><span class="icon-svg" aria-hidden="true">▥</span>Orchestrate</button>
          <button class="chat-turn-changes__action chat-turn-changes__action--primary"><span class="icon-svg" aria-hidden="true">◇</span>Build here</button>
        </div>
      </div>
    </section>\`)`);
  // Container queries settle in the next frames: the Windows runner's Chrome
  // measured a forced layout right after the width change at the old width.
  const measureChanges = (width, allActions = false) => session.evaluate(`(async () => {
    const card = document.querySelector('.chat-turn-changes');
    card.style.width = '${width}px';
    if (${allActions}) card.querySelectorAll('[hidden]').forEach(element => { element.hidden = false; });
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const heading = card.querySelector('.chat-turn-changes__heading');
    const branch = card.querySelector('.chat-turn-changes__branch');
    const controls = card.querySelector('.chat-turn-changes__controls');
    const bar = card.querySelector('.chat-turn-changes__plan-bar');
    const range = document.createRange();
    range.selectNodeContents(branch.lastChild);
    const measure = element => element.getBoundingClientRect().toJSON();
    return {
      card: measure(card), heading: measure(heading), summary: measure(heading.firstElementChild),
      branch: measure(branch), controls: measure(controls), file: measure(card.querySelector('.chat-turn-changes__file')),
      bar: measure(bar), branchLines: range.getClientRects().length,
      buttons: [...controls.querySelectorAll('button')].filter(button => button.getClientRects().length).map(measure),
      planButtons: [...bar.querySelectorAll('button')].filter(button => button.getClientRects().length).map(measure),
    };
  })()`, { awaitPromise: true, timeoutMs: 5_000 });
  for (const width of [660, 540]) {
    const { heading, summary, branch, controls, branchLines } = await measureChanges(width);
    assert.ok(branch.top >= summary.bottom);
    assert.equal(branchLines, 1);
    assert.ok(heading.right <= controls.left);
    assert.ok(controls.top < heading.bottom && controls.bottom > heading.top);
  }
  const narrowChanges = await measureChanges(328);
  assert.ok(narrowChanges.controls.top >= narrowChanges.heading.bottom, `controls wrap below the heading at 328px: ${JSON.stringify(narrowChanges)}`);
  assert.equal(narrowChanges.controls.left, narrowChanges.heading.left);
  assert.ok(narrowChanges.file.top >= narrowChanges.controls.bottom);
  assert.ok(narrowChanges.bar.top >= narrowChanges.file.bottom);
  assert.equal(narrowChanges.branchLines, 1);
  assert.equal(narrowChanges.buttons.length, 2);
  assert.equal(new Set(narrowChanges.buttons.map(button => button.top)).size, 1);
  assert.equal(new Set(narrowChanges.buttons.map(button => button.height)).size, 1);
  assert.equal(narrowChanges.planButtons.length, 2);
  assert.equal(new Set(narrowChanges.planButtons.map(button => button.top)).size, 1);
  const smallestChanges = await measureChanges(220, true);
  assert.ok(smallestChanges.controls.top >= smallestChanges.heading.bottom);
  assert.equal(smallestChanges.buttons.length + smallestChanges.planButtons.length, 5);
  assert.ok([...smallestChanges.buttons, ...smallestChanges.planButtons].every(button => button.left >= smallestChanges.card.left && button.right <= smallestChanges.card.right));
  // code-change-strip-actions.ts drops `data-actions` once no git action shows.
  await session.evaluate(`(() => {
    document.querySelectorAll('.chat-turn-changes__controls button').forEach(button => { button.hidden = true; });
    document.querySelector('.chat-turn-changes__controls').removeAttribute('data-actions');
  })()`);
  assert.equal((await measureChanges(220)).controls.height, 0);
  await session.evaluate(`document.querySelector('.chat-turn-changes').remove()`);

  // The notices observer runs as a microtask, so the composer is hidden before the next frame paints.
  // Chrome on macOS and Windows restyles the Metrics margin only at the next frame, so read the gap then.
  const promptSpacing = await session.evaluate(`(async () => { const out = []; for (const id of ['questionHost', 'toolApprovalHost']) {
    const prompt = document.getElementById(id);
    const composer = document.querySelector('.input-bar');
    const metrics = document.querySelector('.graphite-metrics-trigger');
    prompt.hidden = false;
    await null;
    const composerHidden = getComputedStyle(composer).display === 'none';
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const gap = metrics.getBoundingClientRect().top - prompt.getBoundingClientRect().bottom;
    prompt.hidden = true;
    await null;
    out.push({ id, gap, composerHidden });
  } return out; })()`, { awaitPromise: true });
  for (const { id, gap, composerHidden } of promptSpacing) {
    assert.ok(composerHidden, `${id} should replace the composer`);
    assert.ok(gap > 0, `${id} should have space above Metrics, got ${gap}px`);
  }

  const bubbles = () => session.evaluate(`[...document.querySelectorAll('.msg.user')].map(row => {
    const bubble = row.querySelector('.msg-bubble');
    const trigger = row.querySelector('.message-actions__trigger');
    const { paddingLeft, paddingRight } = getComputedStyle(bubble);
    return { row: row.getBoundingClientRect().toJSON(), bubble: bubble.getBoundingClientRect().toJSON(),
      paddingLeft, paddingRight, trigger: trigger?.getBoundingClientRect().toJSON() };
  })`);
  const resting = await bubbles();
  const [saved, pending, wrapped] = resting;
  assert.equal(saved.bubble.width, pending.bubble.width);
  assert.equal(saved.paddingLeft, saved.paddingRight);
  for (const message of [saved, wrapped]) {
    assert.equal(message.bubble.right, message.row.right);
    assert.ok(message.trigger.left >= message.row.left);
    assert.ok(message.trigger.right < message.bubble.left);
  }
  assert.ok(wrapped.bubble.width <= wrapped.row.width * 0.85);
  assert.ok(wrapped.bubble.height > saved.bubble.height);
  await session.evaluate(`document.querySelector('.message-actions__trigger').focus({ preventScroll: true })`);
  assert.deepEqual(await bubbles(), resting);

  const menus = await session.evaluate(`[...document.querySelectorAll('.message-actions__trigger')].map(trigger => {
    const menu = document.createElement('div');
    menu.className = 'message-actions__menu';
    menu.textContent = 'Copy';
    trigger.after(menu);
    const bounds = menu.getBoundingClientRect().toJSON();
    menu.remove();
    return bounds;
  })`);
  for (const [index, message] of [saved, wrapped].entries()) {
    const menu = menus[index];
    assert.ok(menu.left >= message.row.left && menu.right <= message.row.right);
    assert.ok(menu.left <= message.bubble.left && menu.right > message.trigger.right);
  }

  await session.evaluate(`(() => {
    const transcript = document.querySelector('#chatArea');
    transcript.removeAttribute('id');
    transcript.classList.add('graphite-chat-panel__transcript');
    transcript.style.width = '220px';
    document.documentElement.classList.add('mn-touch');
  })()`);
  // The 220px touch layout reflows every row at once; on the macOS runner two frames were not
  // always enough for it to settle, so read it once two reads in a row agree.
  let touchRows = await bubbles();
  for (let reads = 0, previous = ''; reads < 20 && JSON.stringify(touchRows) !== previous; reads++) {
    previous = JSON.stringify(touchRows);
    touchRows = await bubbles();
  }
  for (const message of touchRows.filter(message => message.trigger)) {
    assert.equal(message.trigger.width, 44);
    assert.ok(message.trigger.left >= message.row.left, `touch ⋮ stays inside its row: ${JSON.stringify(message)}`);
    assert.ok(message.trigger.right < message.bubble.left, `touch ⋮ stays left of the bubble: ${JSON.stringify(message)}`);
  }

  const [main, side] = await session.evaluate(`Array.from(document.querySelectorAll('.input-bar'), bar => {
    const textarea = bar.querySelector('textarea');
    const send = bar.querySelector('.send-btn');
    const field = textarea.getBoundingClientRect();
    const button = send.getBoundingClientRect();
    const bounds = bar.getBoundingClientRect();
    return {
      card: [getComputedStyle(bar).backgroundColor, getComputedStyle(bar).borderRadius],
      field: [getComputedStyle(textarea).fontSize, getComputedStyle(textarea).borderWidth, getComputedStyle(textarea).padding],
      button: [button.width, button.height, getComputedStyle(send).backgroundColor],
      fits: field.bottom <= button.top && button.right <= bounds.right && field.width <= bounds.width,
    };
  })`);
  assert.deepEqual(side, main);
  assert.equal(side.fits, true);

  await session.evaluate(`(() => {
    document.documentElement.classList.remove('mn-touch');
    const transcript = document.querySelector('.graphite-chat-panel__transcript');
    transcript.classList.remove('graphite-chat-panel__transcript');
    transcript.id = 'chatArea';
    transcript.style.width = '';
    const column = document.querySelector('#mainColumn');
    column.style.height = '650px';
    transcript.insertAdjacentHTML('beforeend', '<div class="msg assistant" style="min-height: 800px">A long reply</div>');
    column.querySelector('.chat-viewport').insertAdjacentHTML('afterbegin',
      '<details class="chat-turn-todos chat-todo-panel" open><summary class="chat-turn-todos__header">Todo list</summary>' +
      '<ul class="chat-turn-todos__list"><li>Review the checklist</li></ul></details>');
  })()`);
  const measureChecklist = () => session.evaluate(`(async () => {
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const rect = selector => document.querySelector(selector).getBoundingClientRect().toJSON();
    const area = document.querySelector('#chatArea');
    return { panel: rect('.chat-todo-panel'), composer: rect('#mainColumn > .input-bar'),
      status: rect('.composer-run-status'), scrollport: rect('#chatArea'), message: rect('#chatArea > .msg'),
      column: rect('#mainColumn'), jump: rect('.chat-jump-latest'), overflowing: area.scrollHeight > area.clientHeight };
  })()`, { awaitPromise: true, timeoutMs: 5_000 });
  for (const width of [1440, 1100]) {
    await session.client.send('Emulation.setDeviceMetricsOverride', { width, height: 900, mobile: false, deviceScaleFactor: 1 });
    for (const running of [false, true]) {
      await session.evaluate(`document.querySelector('.composer-run-status').hidden = ${!running}`);
      const { panel, composer, status, scrollport, column, jump, overflowing } = await measureChecklist();
      assert.ok(Math.abs((jump.left + jump.right) - (composer.left + composer.right)) <= 1, 'jump stays centered with bottom checklist');
      assert.ok(overflowing);
      assert.equal(scrollport.right, column.right);
      assert.ok(Math.abs(panel.bottom - composer.top) <= 1, 'checklist touches the composer');
      assert.ok(Math.abs(panel.left - composer.left - (composer.right - panel.right)) <= 1, 'checklist is centered');
      assert.ok(panel.width > 0.8 * composer.width && panel.width < composer.width);
      if (running) assert.ok(status.bottom <= panel.top);
    }
  }

  await session.evaluate("document.querySelector('.chat-todo-panel').open = false");
  const collapsed = await measureChecklist();
  assert.ok(Math.abs(collapsed.panel.bottom - collapsed.composer.top) <= 1);
  await session.evaluate("document.querySelector('.chat-todo-panel').open = true");
  for (const [width, mobile] of [[1100, false], [1579, false], [1580, false], [1920, false], [390, true]]) {
    await session.client.send('Emulation.setDeviceMetricsOverride', { width, height: 900, mobile: false, deviceScaleFactor: 1 });
    await session.evaluate(`(() => {
      const column = document.getElementById('mainColumn');
      column.parentElement.removeAttribute('data-side-open');
      column.classList.toggle('m-thread', ${mobile});
      column.style.width = ${mobile} ? '100%' : '';
      column.style.marginInlineStart = ${mobile} ? '0' : '';
    })()`);
    for (const selector of ['.managed-chat-requests', '#toolApprovalHost', '#questionHost']) {
      await session.evaluate(`document.querySelector(${JSON.stringify(selector)}).hidden = false`);
      const { visible, belowTranscript, aboveChecklist, wide } = await session.evaluate(`(() => {
        const notice = document.querySelector(${JSON.stringify(selector)});
        const panel = document.querySelector('.chat-todo-panel').getBoundingClientRect();
        const rect = notice.getBoundingClientRect();
        const transcript = document.querySelector('#chatArea').getBoundingClientRect();
        const wide = document.getElementById('mainColumn').clientWidth >= 1280;
        notice.hidden = true;
        return { visible: rect.height > 0 && panel.height > 0,
          belowTranscript: rect.top >= transcript.bottom, aboveChecklist: rect.bottom <= panel.top, wide };
      })()`);
      assert.ok(visible, `${selector} and checklist are visible at ${width}px`);
      assert.ok(belowTranscript, `${selector} stays below the transcript with a checklist at ${width}px`);
      if (!wide) assert.ok(aboveChecklist, `${selector} stays above the bottom checklist at ${width}px`);
    }
  }
  await session.evaluate(`(() => {
    const column = document.getElementById('mainColumn');
    column.classList.remove('m-thread');
    column.style.width = '';
    column.style.marginInlineStart = '';
  })()`);
  await session.evaluate("document.getElementById('workspaceSplit').removeAttribute('data-side-open')");
  await session.client.send('Emulation.setDeviceMetricsOverride', { width: 1579, height: 900, mobile: false, deviceScaleFactor: 1 });
  const belowBreakpoint = await measureChecklist();
  assert.ok(Math.abs(belowBreakpoint.panel.bottom - belowBreakpoint.composer.top) <= 1);
  let previousPanelWidth = 0;
  for (const width of [1580, 2200, 3840]) {
    await session.client.send('Emulation.setDeviceMetricsOverride', { width, height: 900, mobile: false, deviceScaleFactor: 1 });
    const wide = await measureChecklist();
    const { panel, scrollport, message, composer, column, jump, overflowing } = wide;
    assert.ok(Math.abs((jump.left + jump.right) - (composer.left + composer.right)) <= 1, `jump stays centered with checklist rail: ${JSON.stringify(wide)}`);
    assert.ok(overflowing);
    assert.equal(scrollport.right, column.right);
    assert.ok(panel.width >= 191 && panel.width <= 352, JSON.stringify(wide));
    assert.ok(message.left - panel.right >= 32 && message.left - panel.right <= 64, JSON.stringify(wide));
    assert.ok(panel.left - column.left >= 32);
    assert.ok(panel.width >= previousPanelWidth);
    previousPanelWidth = panel.width;
    assert.ok(Math.abs((message.left + message.right) - (composer.left + composer.right)) <= 1);
  }
  const { root } = await session.client.send('DOM.getDocument');
  const { nodeId } = await session.client.send('DOM.querySelector', { nodeId: root.nodeId, selector: '.chat-todo-panel > summary' });
  await session.client.send('CSS.enable');
  await session.client.send('CSS.forcePseudoState', { nodeId, forcedPseudoClasses: ['hover'] });
  const corner = await session.evaluate(`(() => {
    const card = document.querySelector('.chat-todo-panel');
    const { left, top } = card.getBoundingClientRect();
    const header = card.querySelector('summary');
    return { hovered: header.matches(':hover'), overflow: getComputedStyle(card).overflow,
      topRadius: parseFloat(getComputedStyle(header).borderTopLeftRadius),
      hit: card.contains(document.elementFromPoint(left + 1, top + 1)) };
  })()`);
  assert.deepEqual(corner, { hovered: true, overflow: 'clip', topRadius: 14, hit: false });

  await session.evaluate(`(() => {
    document.getElementById('workspaceSplit').remove();
    document.body.insertAdjacentHTML('beforeend', '<section class="auto-root" style="height: 860px"><div class="auto-job">' +
      '<header class="auto-job__bar">Build check</header><div class="auto-job__body">' +
      '<aside class="auto-job__list">Runs</aside><div class="auto-job__run"><div class="auto-transcript">' +
      '<div class="auto-transcript__body chat-thread chat-thread--bubble-prompts" data-chat-view="compact">' +
      '<div class="msg user"><div class="msg-bubble">Check the build</div></div>' +
      '<button class="chat-work" aria-expanded="true">Worked</button>' +
      '<div class="tool-call-msg chat-step"><details class="tool-call-details"><summary class="tool-call-summary">Run</summary></details></div>' +
      '<div class="msg assistant"><div class="msg-bubble msg-bubble--md"><p>Build passed.</p></div></div>' +
      '<div class="chat-reply-foot"><button class="chat-reply-foot__btn">Copy</button></div>' +
      '</div></div><footer class="auto-runfoot">Done<button class="auto-btn">Continue in Code</button></footer>' +
      '</div><aside class="auto-job__rail">Settings</aside></div></div></section>');
  })()`);
  for (const width of [1024, 390]) {
    await session.client.send('Emulation.setDeviceMetricsOverride', { width, height: 900, mobile: false, deviceScaleFactor: 1 });
    const { gaps, prompt, thread, toolBorder, lead } = await session.evaluate(`(() => {
      const body = document.querySelector('.auto-transcript__body');
      const prompt = body.querySelector('.msg.user .msg-bubble');
      const rows = [...body.children].map(row => row.getBoundingClientRect());
      return {
        gaps: rows.slice(1).map((row, i) => row.top - rows[i].bottom),
        prompt: prompt.getBoundingClientRect().toJSON(),
        thread: body.getBoundingClientRect().toJSON(),
        toolBorder: getComputedStyle(body.querySelector('.tool-call-details')).borderTopColor,
        lead: getComputedStyle(prompt, '::before').content,
      };
    })()`);
    assert.ok(gaps.every(gap => gap >= 8), `Automation rows should have room at ${width}px: ${gaps}`);
    assert.equal(prompt.right, thread.right);
    assert.ok(prompt.width < thread.width / 2);
    assert.equal(lead, 'none');
    assert.equal(toolBorder, 'rgba(0, 0, 0, 0)');
  }

  // Paged history wraps settled rows in a page; they must read exactly like the thread's own rows.
  const paged = await session.evaluate(`(() => {
    const body = document.querySelector('.auto-transcript__body');
    const direct = body.querySelector(':scope > .tool-call-msg');
    direct.querySelector('summary').insertAdjacentHTML('beforeend', '<span class="tool-call-action">Run</span>');
    const range = document.createElement('div');
    range.className = 'history-work-range';
    range.innerHTML = '<div class="history-work-page chat-thread">' + direct.outerHTML + '</div>';
    direct.after(range);
    const read = row => {
      const details = getComputedStyle(row.querySelector('.tool-call-details'));
      const action = getComputedStyle(row.querySelector('.tool-call-action'));
      return { background: details.backgroundColor, border: details.borderTopColor, weight: action.fontWeight, size: action.fontSize };
    };
    const result = { direct: read(direct), paged: read(range.querySelector('.tool-call-msg')) };
    range.remove();
    direct.querySelector('.tool-call-action').remove();
    return result;
  })()`);
  assert.deepEqual(paged.paged, paged.direct);
  assert.equal(paged.paged.background, 'rgba(0, 0, 0, 0)');

  await session.client.send('Emulation.setDeviceMetricsOverride', { width: 1400, height: 900, mobile: false, deviceScaleFactor: 1 });
  for (const long of [false, true]) {
    const { footerGap, scrolls, rootScrolls } = await session.evaluate(`(() => {
      const root = document.querySelector('.auto-root');
      const transcript = root.querySelector('.auto-transcript');
      const footer = root.querySelector('.auto-runfoot');
      if (${long}) transcript.querySelector('.msg.assistant p').textContent = 'Build passed. '.repeat(1000);
      return {
        footerGap: root.getBoundingClientRect().bottom - footer.getBoundingClientRect().bottom,
        scrolls: transcript.scrollHeight > transcript.clientHeight,
        rootScrolls: root.scrollHeight > root.clientHeight,
      };
    })()`);
    assert.equal(footerGap, 0);
    assert.equal(scrolls, long);
    assert.equal(rootScrolls, false);
  }
});

import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { discoverBrowser, launchBrowser } from '../../server/browser-driver/index.js';

test('Graphite issue details stay full height while the bulk toolbar is visible', { timeout: 30_000 }, async t => {
  const browser = await discoverBrowser();
  if (!browser.available) return t.skip(browser.detail);
  const styles = await Promise.all(['tokens', 'issues', 'graphite-apps'].map(name =>
    readFile(new URL(`../../src/styles/${name}.css`, import.meta.url), 'utf8')));
  const rows = Array.from({ length: 36 }, (_, index) => `<div class="issues-row">
    <span class="issues-row__id">COL-${index + 1}</span>
    <span class="issues-row__priority">–</span>
    <span class="issues-row__type">Task</span>
    <span class="issues-row__title">Issue ${index + 1}</span>
    <span class="issues-row__labels"></span>
    <span class="issues-row__agent"></span>
    <span class="issues-row__status">Backlog</span>
    <span class="issues-row__workspace issues-workspace-label">
      <button class="issues-workspace-label__filter">coltiva-backend</button>,
      <button class="issues-workspace-label__filter">coltiva-frontend</button>
    </span>
    <time class="issues-row__created">1d</time>
  </div>`).join('');
  const actions = ['Status', 'Priority', 'Assignee', 'Labels', 'Project', 'Delete', 'Clear']
    .map(action => `<button class="issues-btn">${action}</button>`).join('');
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end(`<!doctype html><html class="mn-graphite-apps"><style>${styles.join('\n')}
      * { box-sizing: border-box; } body { height: 100vh; margin: 0; }
    </style>
    <main class="issues-page is-open">
      <div class="issues-shell is-detail is-detail-inline">
        <div class="issues-body">
          <div class="issues-selection-bar" hidden>
            <span class="issues-selection-bar__count">2 issues selected</span>
            <div class="issues-selection-bar__actions">${actions}</div>
          </div>
          <div class="issues-list-pane"><div class="issues-main">${rows}</div></div>
          <button class="issues-detail-scrim" hidden></button>
          <div class="issues-detail-host is-open">
            <div class="issues-detail">
              <div class="issues-detail__sticky">
                <header class="issues-detail__header">
                  <span class="issues-detail__breadcrumb">Issues /</span>
                  <div class="issues-detail__identity">
                    <button class="issues-detail__id">MIN-1051<span class="issues-detail__id-copy">⧉</span></button>
                    <span class="issues-github-sync-badge">GitHub · Needs push</span>
                  </div>
                  <div class="issues-detail__header-actions">
                    <nav class="issues-detail__navigation"><span class="issues-detail__position">1 / 36</span>
                      <button class="issues-detail__icon-btn">↑</button><button class="issues-detail__icon-btn">↓</button>
                    </nav>
                    <button class="issues-detail__icon-btn">…</button><button class="issues-detail__icon-btn">×</button>
                  </div>
                </header>
              </div>
              <div class="issues-detail__scroll">${rows}</div>
              <div class="issues-detail__workflow">Work on this</div>
            </div>
          </div>
        </div>
      </div>
    </main>`);
  });
  const scratch = await mkdtemp(path.join(os.tmpdir(), 'minnow-issues-layout-'));
  let session;
  t.after(async () => {
    await session?.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await rm(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const result = await launchBrowser({
    executablePath: browser.executablePath, profileDir: path.join(scratch, 'profile'),
    allowedOriginPatterns: ['http://127.0.0.1:*'], viewport: { width: 1440, height: 900 },
    hardTimeoutMs: 25_000,
  });
  assert.ok(result.ok, result.detail);
  session = result.session;
  await session.navigate(`http://127.0.0.1:${server.address().port}/`);

  const measure = visible => session.evaluate(`(() => {
    const bar = document.querySelector('.issues-selection-bar');
    bar.hidden = ${!visible};
    const bounds = selector => document.querySelector(selector).getBoundingClientRect().toJSON();
    const list = document.querySelector('.issues-list-pane');
    const detailScroll = document.querySelector('.issues-detail__scroll');
    return {
      body: bounds('.issues-body'), bar: bounds('.issues-selection-bar'),
      list: bounds('.issues-list-pane'), detail: bounds('.issues-detail-host'),
      workflow: bounds('.issues-detail__workflow'),
      title: bounds('.issues-list-pane .issues-row__title'),
      workspace: bounds('.issues-list-pane .issues-row__workspace'),
      listOverflows: list.scrollHeight > list.clientHeight,
      detailOverflows: detailScroll.scrollHeight > detailScroll.clientHeight,
    };
  })()`);

  const initial = await measure(false);
  assert.equal(initial.list.top, initial.body.top);
  assert.equal(initial.detail.bottom, initial.body.bottom);
  let wideBarHeight;
  for (const width of [1440, 800]) {
    await session.client.send('Emulation.setDeviceMetricsOverride', { width, height: 900, mobile: false, deviceScaleFactor: 1 });
    const { body, bar, list, detail, workflow, title, workspace, listOverflows, detailOverflows } = await measure(true);
    assert.ok(bar.height > 0 && bar.height < 120, `Toolbar height at ${width}px: ${bar.height} (body: ${body.height}px)`);
    assert.equal(bar.top, body.top);
    assert.equal(bar.bottom, list.top, JSON.stringify({ body, bar, list, detail }));
    assert.equal(list.bottom, body.bottom);
    assert.equal(bar.right, detail.left);
    assert.equal(list.right, detail.left);
    assert.equal(detail.top, body.top);
    assert.equal(detail.bottom, body.bottom);
    assert.equal(workflow.bottom, detail.bottom);
    assert.ok(listOverflows);
    assert.ok(detailOverflows);
    assert.ok(workspace.width > 0 && workspace.right <= list.right, 'The workspace label stays within the list');
    if (width === 1440) assert.ok(workspace.left >= title.right, 'Wide rows put workspace beside the title');
    else assert.ok(workspace.top >= title.bottom, 'Narrow rows put workspace below the title');
    if (width === 1440) wideBarHeight = bar.height;
    else assert.ok(bar.height > wideBarHeight, 'The toolbar wraps when the list column is narrow');
  }
  const cleared = await measure(false);
  assert.equal(cleared.list.top, cleared.body.top);
  assert.equal(cleared.detail.bottom, cleared.body.bottom);
  await session.client.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, mobile: false, deviceScaleFactor: 1 });
  const withWorkspace = await measure(false);
  await session.evaluate("document.querySelector('.issues-shell').classList.add('is-workspace-column-hidden')");
  const withoutWorkspace = await measure(false);
  assert.equal(withoutWorkspace.workspace.width, 0);
  assert.ok(withoutWorkspace.title.width > withWorkspace.title.width, 'Single-repo layout reclaims the Workspace track');
  await session.evaluate("document.querySelector('.issues-shell').classList.remove('is-workspace-column-hidden')");

  // MIN-1059: a very collapsed list stacks the title under the identity line.
  for (const width of [280, 420, 640]) {
    const row = await session.evaluate(`(() => {
      document.querySelector('.issues-list-pane').style.maxWidth = '${width}px';
      const el = document.querySelector('.issues-list-pane .issues-row');
      const rect = selector => el.querySelector(selector).getBoundingClientRect().toJSON();
      return { row: el.getBoundingClientRect().toJSON(), id: rect('.issues-row__id'), title: rect('.issues-row__title'),
        created: rect('.issues-row__created'), workspace: rect('.issues-row__workspace'),
        labels: rect('.issues-row__labels'), overflows: el.scrollWidth > el.clientWidth };
    })()`);
    const detail = `${width}px: ${JSON.stringify(row)}`;
    assert.ok(row.title.top >= row.id.bottom, `Title sits below the identity line at ${detail}`);
    assert.ok(row.title.width >= row.row.width * 0.6, `Title spans the row at ${detail}`);
    assert.ok(row.created.width > 0 && row.created.right <= row.row.right, `Age stays visible at ${detail}`);
    assert.ok(row.workspace.top >= row.title.bottom, `Workspace drops below the title at ${detail}`);
    assert.equal(row.labels.width, 0, `Labels move to the detail pane at ${detail}`);
    assert.equal(row.overflows, false, `Row does not overflow at ${detail}`);
  }
  await session.evaluate("document.querySelector('.issues-list-pane').style.maxWidth = ''");

  for (const width of [320, 380, 520, 800]) {
    const layout = await session.evaluate(`(() => {
      const sticky = document.querySelector('.issues-detail__sticky');
      sticky.style.width = '${width}px';
      const rect = selector => document.querySelector(selector).getBoundingClientRect().toJSON();
      const id = document.querySelector('.issues-detail__id');
      return { id: rect('.issues-detail__id'), badge: rect('.issues-github-sync-badge'),
        header: rect('.issues-detail__header'), clipped: id.scrollWidth > id.clientWidth };
    })()`);
    assert.ok(Math.abs((layout.id.top + layout.id.height / 2) - (layout.badge.top + layout.badge.height / 2)) < 1,
      `ID and sync chip stay on the same line at ${width}px: ${JSON.stringify(layout)}`);
    assert.equal(layout.clipped, false);
    assert.ok(layout.badge.right <= layout.header.right + 1, 'Sync chip fits the header');
  }
});

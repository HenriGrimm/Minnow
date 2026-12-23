import test from 'node:test';
import assert from 'node:assert/strict';
import { MAX_VISUAL_HTML, toolShowVisual } from '../../server/tools/show-visual.js';
import { DEFAULT_HEADLESS_TOOL_IDS } from '../../server/runner/tool-set.js';
import { BUILT_IN_TOOLS } from '../../server/tools/builtin-catalog.js';

test('confirms a drawable visual without echoing its html', async () => {
  const result = await toolShowVisual({ title: ' Queue ', html: '<div style="width:100vw;height:20px"></div>' });
  assert.deepEqual(JSON.parse(result), { kind: 'chat-visual', version: 1, title: 'Queue' });
  assert.ok(DEFAULT_HEADLESS_TOOL_IDS.includes('show_visual'));
  assert.ok(BUILT_IN_TOOLS.some((tool) => tool.id === 'show_visual'));
});

test('rejects what the frame cannot draw, and says what to do instead', async () => {
  const html = '<p>ok</p>';
  await assert.rejects(toolShowVisual({ title: '', html }), /title/);
  await assert.rejects(toolShowVisual({ title: 'x'.repeat(161), html }), /title/);
  await assert.rejects(toolShowVisual({ title: 'A', html: ' ' }), /html is required/);
  await assert.rejects(toolShowVisual({ title: 'A', html: 'x'.repeat(MAX_VISUAL_HTML + 1) }), /at most/);
  for (const unit of ['100vh', '50dvh', '10.5vmin', '2vmax']) {
    await assert.rejects(toolShowVisual({ title: 'A', html: `<div style="height:${unit}">` }), /Use px/);
  }
  for (const tag of ['<script src="https://cdn.example/x.js">', "<link rel=stylesheet href='//cdn.example/x.css'>", '<img alt="" src=http://a.example/b.png>']) {
    await assert.rejects(toolShowVisual({ title: 'A', html: tag }), /no network access/);
  }
});

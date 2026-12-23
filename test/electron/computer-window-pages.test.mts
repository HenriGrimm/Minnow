import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  barThemeFor, computerBarHtml, computerBarUpdate, connectionLabel, parseComputerViewUrl,
} from '../../electron/computer-window-pages.ts';

const ID = 'a1b2c3d4e5f6a1b2c3d4e5f6';

test('only the local view of that same computer can be opened', () => {
  const good = `http://${ID}.minnow.localhost:9482/__minnow/open?key=abc`;
  assert.equal(parseComputerViewUrl(ID, good)?.href, good);
  for (const bad of [
    good.replace('http:', 'https:'), good.replace('/__minnow/open', '/'), good.replace('.minnow.localhost', '.example.com'),
    good.replace(ID, 'b'.repeat(24)), `http://${ID}.minnow.localhost.example.com/__minnow/open`, 'file:///etc/passwd', '', null, 4,
  ]) assert.equal(parseComputerViewUrl(ID, bad), null, String(bad));
});

test("another computer's name is shown as text, never as markup or code", () => {
  const name = `<img src=x onerror=alert(1)>"'&\u2028`;
  assert.ok(!computerBarHtml(name, 'linux').includes('<img'));
  const nodes = new Map<string, { textContent: string }>();
  const document = {
    title: '', body: { dataset: {} as Record<string, string> },
    getElementById: (id: string) => { if (!nodes.has(id)) nodes.set(id, { textContent: '' }); return nodes.get(id); },
  };
  new Function('document', computerBarUpdate(name, 'offline', null))(document);
  assert.equal(nodes.get('name')?.textContent, name);
  assert.equal(document.body.dataset.state, 'offline');
  assert.equal(nodes.get('state')?.textContent, 'Not reachable. Reconnecting…');
});

test('the bar says which way it is connected', () => {
  assert.equal(connectionLabel('online', 'lan'), 'Connected over home Wi-Fi');
  assert.equal(connectionLabel('online', 'anywhere'), 'Connected through Anywhere');
});

test('the bar is light or dark like the page below, and follows the system until that is known', () => {
  assert.equal(barThemeFor('#09090b', 'light'), 'dark');
  assert.equal(barThemeFor('#ffffff', 'dark'), 'light');
  assert.equal(barThemeFor(null, 'light'), 'light');
  assert.equal(barThemeFor('url(x)', 'dark'), 'dark');
});

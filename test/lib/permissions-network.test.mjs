/**
 * A URL fetched from this computer is judged by where it leads: public sites
 * run in Auto; this computer and the local network ask (a chat grant covers the
 * origin); link-local and cloud metadata addresses ask every time below Full.
 */

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { classifyToolCall, decidePermission } from '../../src/lib/permissions.mjs';

const opts = { workspaceRoots: ['/Users/me/project'], homeDir: '/Users/me', minnowHome: '/Users/me/.minnow' };
const action = (url, extra = {}, tool = 'fetch_web_content') => classifyToolCall(tool, { url, query: 'x' }, { ...opts, ...extra });
const decide = (level, a, grants = []) => decidePermission(level, a, { grants }).decision;

describe('fetch targets on this computer or the local network', () => {
  const local = [
    'http://127.0.0.1:9473/',
    'http://localhost:3000/',
    'http://app.localhost/',
    'http://[::1]:8080/',
    'http://[::ffff:127.0.0.1]:9473/',
    'http://2130706433/',
    'http://0x7f.1/',
    'http://0/',
    'http://10.0.0.5/admin',
    'http://192.168.1.1/',
    'http://100.101.102.103/',
    'http://[fd12::1]/',
    'http://nas.local/',
    'http://router/',
  ];

  test('ask in Auto, run in Full, and a chat grant covers that origin only', () => {
    for (const url of local) {
      for (const tool of ['fetch_web_content', 'rag_web_content']) {
        const a = action(url, {}, tool);
        assert.equal(a.risk, 'elevated', `${tool} ${url}`);
        assert.equal(decide('auto', a), 'ask', `${tool} ${url}`);
        assert.equal(decide('full', a), 'allow', url);
        assert.equal(decide('auto', a, [a.grant.key]), 'allow', url);
      }
    }
    const granted = action('http://localhost:3000/').grant.key;
    assert.equal(decide('auto', action('http://localhost:9473/'), [granted]), 'ask');
  });

  test('link-local and cloud metadata addresses ask even with a grant; Full still runs them', () => {
    for (const url of ['http://169.254.169.254/latest/meta-data/', 'http://[fd00:ec2::254]/', 'http://metadata.google.internal/',
      'http://[::ffff:169.254.169.254]/', 'http://169.254.10.1/', 'http://[fe80::1]/']) {
      const a = action(url);
      assert.equal(a.risk, 'high', url);
      assert.equal(decide('auto', a, [a.grant.key]), 'ask', url);
      assert.equal(decide('full', a), 'allow', url);
    }
  });

  test('a public name that DNS resolves to this computer asks like localhost', () => {
    const facts = { networkTargets: { 'rebind.example.com': 'loopback' } };
    assert.equal(decide('auto', action('http://rebind.example.com/', facts)), 'ask');
    assert.deepEqual(action('http://rebind.example.com/', facts).network,
      { origin: 'http://rebind.example.com', hostname: 'rebind.example.com', category: 'loopback' });
    // A DNS answer never makes a known-local name public.
    assert.equal(action('http://localhost/', { networkTargets: { localhost: 'public' } }).risk, 'elevated');
  });

  test('public sites still run in Auto and carry no network approval', () => {
    for (const url of ['https://example.com/', 'https://8.8.8.8/', 'https://[2606:4700::1111]/', 'http://[64:ff9b::808:808]/']) {
      const a = action(url);
      assert.equal(a.risk, 'low', url);
      assert.equal(a.network?.category, 'public', url);
      assert.equal(decide('auto', a), 'allow', url);
    }
    // Tavily fetches on its own servers, so the target's location does not matter.
    assert.equal(action('http://127.0.0.1/', {}, 'web_extract').risk, 'low');
  });
});

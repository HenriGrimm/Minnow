/**
 * The seeded LM Studio default is not a choice; only set-active is. The client
 * uses `activeProviderChosen` to decide whether an unreachable active provider
 * is worth an error card on first run.
 */

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  createProviderTestServer,
  httpRequest,
  rmTestHome,
  setTestHome,
} from './test-helpers.js';
import { listProviders, setActiveProviderId } from '../../server/providers/store.js';

let homeDir;
let server;
let baseUrl;

before(async () => {
  homeDir = setTestHome(process.env, 'minnow-active-provider-chosen');
  await rmTestHome(homeDir);
  server = createProviderTestServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  baseUrl = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
  await rmTestHome(homeDir);
});

describe('active provider choice', () => {
  it('a fresh home seeds LM Studio as active without calling it a choice', async () => {
    const list = await listProviders();
    assert.equal(list.activeProviderId, 'lm-studio-local');
    assert.equal(list.activeProviderChosen, false);
    const lm = list.providers.find((provider) => provider.id === 'lm-studio-local');
    assert.ok(lm);
    assert.equal(lm.createdAt, lm.updatedAt, 'An untouched seed keeps createdAt === updatedAt.');
  });

  it('set-active from the API records an explicit choice', async () => {
    const res = await httpRequest(baseUrl, 'POST', '/api/providers/lm-studio-local/set-active');
    assert.equal(res.status, 200);
    const list = await listProviders();
    assert.equal(list.activeProviderId, 'lm-studio-local');
    assert.equal(list.activeProviderChosen, true);
  });

  it('a serve or fallback switching the active provider is not a choice', async () => {
    await setActiveProviderId('llama-cpp-local');
    const list = await listProviders();
    assert.equal(list.activeProviderId, 'llama-cpp-local');
    assert.equal(list.activeProviderChosen, false);
  });
});

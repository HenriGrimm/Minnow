import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { createDefaultIssuesTaxonomy, type IssuesTaxonomy } from '../../src/issues/taxonomy.ts';
import { setStorageModeForTests } from '../../src/config/storage-mode.ts';
import { setIssuesStateForTests } from '../../src/state/issues-store.ts';
import { ISSUES_COMPAT_VERSION, ISSUES_SCHEMA_VERSION } from '../../src/types.ts';
import {
  getIssuesTaxonomySync,
  saveIssuesTaxonomyNow,
  setIssuesTaxonomy,
  setIssuesTaxonomyForTests,
} from '../../src/state/issues-taxonomy-store.ts';

type Put = { body: IssuesTaxonomy; settle: (ok: boolean) => void };

describe('issues taxonomy saves', () => {
  const originalFetch = globalThis.fetch;
  let puts: Put[];

  beforeEach(() => {
    puts = [];
    setStorageModeForTests('server');
    setIssuesStateForTests({
      version: ISSUES_COMPAT_VERSION,
      schemaRevision: ISSUES_SCHEMA_VERSION,
      nextId: 1,
      issues: [],
      workspaces: {},
    });
    setIssuesTaxonomyForTests(createDefaultIssuesTaxonomy());
    globalThis.fetch = (async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as IssuesTaxonomy;
      return new Promise<Response>((resolve) => {
        puts.push({
          body,
          settle: (ok) =>
            resolve(
              ok
                ? Response.json({ ok: true })
                : Response.json({ error: 'disk full' }, { status: 500 }),
            ),
        });
      });
    }) as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    setIssuesTaxonomyForTests(null);
    setIssuesStateForTests(null);
    setStorageModeForTests(null);
  });

  function withTypeLabel(label: string): IssuesTaxonomy {
    const next = structuredClone(getIssuesTaxonomySync());
    next.types[0] = { ...next.types[0], label };
    return next;
  }

  const tick = () => new Promise((resolve) => setImmediate(resolve));

  it('one explicit save sends one write and replaces the debounced one', async () => {
    setIssuesTaxonomy(withTypeLabel('A'));
    const saved = saveIssuesTaxonomyNow();
    await tick();
    assert.equal(puts.length, 1);
    puts[0].settle(true);
    await saved;
    await new Promise((resolve) => setTimeout(resolve, 450));
    assert.equal(puts.length, 1, 'the debounced save was replaced by the explicit one');
  });

  it('writes never overlap and the latest edit is written last', async () => {
    setIssuesTaxonomy(withTypeLabel('A'));
    const first = saveIssuesTaxonomyNow();
    await tick();
    setIssuesTaxonomy(withTypeLabel('B'));
    const second = saveIssuesTaxonomyNow();
    const third = saveIssuesTaxonomyNow();
    assert.equal(second, third, 'saves asked for while one is waiting share it');
    await tick();
    assert.equal(puts.length, 1, 'B waits until A finishes');
    puts[0].settle(true);
    await first;
    await tick();
    assert.equal(puts.length, 2);
    assert.equal(puts[1].body.types[0].label, 'B');
    puts[1].settle(true);
    await second;
  });

  it('a rejected write rejects the save and the next save retries the edit', async () => {
    setIssuesTaxonomy(withTypeLabel('C'));
    const failed = saveIssuesTaxonomyNow();
    await tick();
    puts[0].settle(false);
    await assert.rejects(failed);
    const retry = saveIssuesTaxonomyNow();
    await tick();
    assert.equal(puts.length, 2);
    assert.equal(puts[1].body.types[0].label, 'C');
    puts[1].settle(true);
    await retry;
  });

  it('a failed older write does not block the newer one', async () => {
    setIssuesTaxonomy(withTypeLabel('A'));
    const first = saveIssuesTaxonomyNow();
    await tick();
    setIssuesTaxonomy(withTypeLabel('B'));
    const second = saveIssuesTaxonomyNow();
    puts[0].settle(false);
    await assert.rejects(first);
    await tick();
    assert.equal(puts[1].body.types[0].label, 'B');
    puts[1].settle(true);
    await second;
  });
});

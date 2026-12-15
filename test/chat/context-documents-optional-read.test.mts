import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import {
  resetContextDocumentMissesForTests,
  retrieveContextDocumentsBlock,
} from '../../src/chat/context-documents/injection.ts';

// Most projects have no AGENTS.md. Probing for it used to cost a 404 per read,
// which the browser logs as a red console error on every chat open and send.
describe('optional context document reads', () => {
  const originalFetch = globalThis.fetch;
  const originalWindow = globalThis.window;
  let seen: string[] = [];

  beforeEach(() => {
    resetContextDocumentMissesForTests();
    seen = [];
    globalThis.window = { location: { origin: 'http://localhost:9473' } } as typeof window;
  });
  afterEach(() => {
    globalThis.fetch = originalFetch;
    globalThis.window = originalWindow;
  });

  const documents = { maxTotalChars: 48_000, enabledPresets: ['agents-md'], customPaths: [] };

  it('asks with ifExists, so a missing file is a 204 and not a logged 404', async () => {
    globalThis.fetch = async input => {
      const url = String(input);
      seen.push(url);
      return new Response(null, { status: 204 });
    };
    const block = await retrieveContextDocumentsBlock({ repoPath: 'C:/work/app', documents });
    assert.equal(block, '');
    const reads = seen.filter(url => url.includes('/api/preview/file/'));
    assert.equal(reads.length, 1);
    assert.equal(new URL(reads[0]).searchParams.get('ifExists'), '1');

    // The miss is remembered, so the next estimate does not ask again.
    await retrieveContextDocumentsBlock({ repoPath: 'C:/work/app', documents });
    assert.equal(seen.filter(url => url.includes('/api/preview/file/')).length, 1);
  });

  it('still reads a file that exists, and treats an old server 404 as missing', async () => {
    globalThis.fetch = async input => {
      const url = String(input);
      seen.push(url);
      if (url.includes('/api/preview/file/AGENTS.md')) return new Response('# Rules\nUse tabs.', { status: 200 });
      return new Response(null, { status: 204 });
    };
    const block = await retrieveContextDocumentsBlock({ repoPath: 'C:/work/app', documents });
    assert.match(block, /Use tabs\./);

    resetContextDocumentMissesForTests();
    globalThis.fetch = async () => new Response(JSON.stringify({ error: 'ENOENT' }), { status: 404 });
    assert.equal(await retrieveContextDocumentsBlock({ repoPath: 'C:/work/other', documents }), '');
  });
});

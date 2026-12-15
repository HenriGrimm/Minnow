/**
 * Search enrichment — ranked page excerpts appended to a result listing.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  appendResultExcerpts,
  formatResultExcerpts,
} from '../../server/tools/search-enrich.js';

const RESULT = {
  title: 'chokidar - npm',
  url: 'https://www.npmjs.com/package/chokidar',
  snippet: 'Neat wrapper around fs.watch',
};

describe('formatResultExcerpts', () => {
  it('renders title, url, and ranked passages', () => {
    const text = formatResultExcerpts('chokidar watch options', [
      { result: RESULT, excerpts: ['awaitWriteFinish stabilises writes.', 'usePolling falls back to stat polling.'] },
    ]);

    assert.match(text, /Page excerpts for "chokidar watch options"/);
    assert.match(text, /\[1\] chokidar - npm/);
    assert.match(text, /https:\/\/www\.npmjs\.com\/package\/chokidar/);
    assert.match(text, /- awaitWriteFinish stabilises writes\./);
    assert.match(text, /- usePolling falls back to stat polling\./);
  });

  it('reports an unreadable page inline instead of dropping it', () => {
    const text = formatResultExcerpts('chokidar', [
      { result: RESULT, excerpts: [], error: 'Error: HTTP 403' },
    ]);
    assert.match(text, /could not read page: Error: HTTP 403/);
  });

  it('notes when a page yielded no matching passages', () => {
    const text = formatResultExcerpts('chokidar', [{ result: RESULT, excerpts: [] }]);
    assert.match(text, /no passages matched the query/);
  });

  it('returns empty string when there is nothing to render', () => {
    assert.equal(formatResultExcerpts('chokidar', []), '');
  });
});

describe('appendResultExcerpts', () => {
  it('returns the listing unchanged when there are no results', async () => {
    const listing = 'No SearXNG results found for: chokidar';
    assert.equal(await appendResultExcerpts('chokidar', [], listing), listing);
  });

  it('appends excerpts below the original listing', async () => {
    // Deep reads go through the egress guard and are public-only, so a result
    // that points at this computer is listed as unreadable (and nothing here
    // touches the real network).
    const listing = 'SearXNG search results for "chokidar":\n\n1. chokidar - npm';
    const text = await appendResultExcerpts('chokidar awaitWriteFinish',
      [{ ...RESULT, url: 'http://127.0.0.1:9/package/chokidar' }], listing, { pageLimit: 1 });
    assert.ok(text.startsWith(listing), 'original listing must be preserved');
    assert.match(text, /Page excerpts for "chokidar awaitWriteFinish"/);
    assert.match(text, /could not read page: Error: Refused/);
  });
});

/**
 * The desktop shell proves it holds the session token by sending it on its own
 * page loads; nothing else in its session (and no other origin) gets the header.
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { installShellTokenHeader, isShellDocumentRequest, SHELL_TOKEN_HEADER } from '../../electron/shell-token-header.ts';

type Details = { url: string; resourceType?: string; requestHeaders: Record<string, string> };

function fakeSession() {
  let filter: { urls: string[]; types?: string[] } | null = null;
  let listener: ((details: Details, cb: (r: { requestHeaders: Record<string, string> }) => void) => void) | null = null;
  const ses = {
    webRequest: {
      onBeforeSendHeaders(f: typeof filter, l: typeof listener) { filter = f; listener = l; },
    },
  };
  const send = (details: Omit<Details, 'requestHeaders'>) => {
    let out: Record<string, string> = {};
    listener!({ ...details, requestHeaders: { Accept: 'text/html' } }, (r) => { out = r.requestHeaders; });
    return out;
  };
  return { ses, send, filter: () => filter };
}

test('only top-level loads of the exact app origin carry the token', () => {
  const { ses, send, filter } = fakeSession();
  installShellTokenHeader(ses as never, 'http://127.0.0.1:9473/', () => 'tok');
  assert.deepEqual(filter(), { urls: ['http://127.0.0.1:9473/*'], types: ['mainFrame'] });
  assert.equal(send({ url: 'http://127.0.0.1:9473/#/app/code', resourceType: 'mainFrame' })[SHELL_TOKEN_HEADER], 'tok');
  for (const details of [
    { url: 'http://127.0.0.1:9473/src/main.ts', resourceType: 'script' },
    { url: 'http://127.0.0.1:9473/', resourceType: 'subFrame' },
    { url: 'http://127.0.0.1:9474/', resourceType: 'mainFrame' },
    { url: 'http://localhost:9473/', resourceType: 'mainFrame' },
    { url: 'https://example.com/', resourceType: 'mainFrame' },
  ]) {
    assert.equal(send(details)[SHELL_TOKEN_HEADER], undefined, details.url);
  }
  assert.equal(isShellDocumentRequest({ url: 'not a url', resourceType: 'mainFrame' }, 'http://127.0.0.1:9473'), false);
});

test('a missing token sends the request unchanged', () => {
  const { ses, send } = fakeSession();
  installShellTokenHeader(ses as never, 'http://localhost:9473/', () => '');
  assert.deepEqual(send({ url: 'http://localhost:9473/', resourceType: 'mainFrame' }), { Accept: 'text/html' });
});

test("the shell's default session gets the header; preview and agent browser partitions do not", () => {
  const main = readFileSync(new URL('../../electron/main.ts', import.meta.url), 'utf8');
  assert.match(main, /installShellTokenHeader\(session\.defaultSession, shellBaseUrl, readServerSessionToken\)/);
  assert.equal((main.match(/installShellTokenHeader\(/g) ?? []).length, 1);
});

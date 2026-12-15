import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { addHeadlessFolders, headlessFoldersBlock, loadHeadlessFolders } from '../../src/headless/workspace-folders.ts';

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });
const answer = (status: number, body: unknown) => {
  const calls: unknown[] = [];
  globalThis.fetch = (async (_url: string, init?: RequestInit) => {
    calls.push(init?.body ? JSON.parse(String(init.body)) : null);
    return new Response(JSON.stringify(body), { status });
  }) as typeof fetch;
  return calls;
};
const folder = (id: string, path: string, exists = true) => ({ id, name: id, path, isMain: id === '.', exists });

test('one folder adds nothing to the prompt', async () => {
  answer(200, { folders: [folder('.', 'C:\\web')] });
  await loadHeadlessFolders('C:\\web');
  assert.equal(headlessFoldersBlock('C:\\web'), null);
});

test('the prompt names every folder and says which is missing', async () => {
  answer(200, { folders: [folder('.', 'C:\\web'), folder('api', 'D:\\api'), folder('old', 'E:\\old', false)] });
  await loadHeadlessFolders('C:\\web');
  const block = headlessFoldersBlock('C:\\web')!;
  assert.match(block, /- main — C:\/web\n- `@api` — D:\/api\n- `@old` — E:\/old \(not available right now\)/);
  answer(404, {});
  await loadHeadlessFolders('C:\\web');
  assert.equal(headlessFoldersBlock('C:\\web'), null);
});

test('adding a folder that is already there is fine, any other refusal stops the run', async () => {
  const calls = answer(409, { code: 'already-added', error: 'api is already in this workspace.' });
  await addHeadlessFolders('C:\\web', ['D:\\api']);
  assert.deepEqual(calls, [{ path: 'D:\\api', workspace: 'C:\\web' }]);
  answer(409, { code: 'drive-root', error: 'D:\\ is a whole drive. Choose a folder inside it.' });
  await assert.rejects(addHeadlessFolders('C:\\web', ['D:\\']), /--add-dir D:\\: .*whole drive/);
});

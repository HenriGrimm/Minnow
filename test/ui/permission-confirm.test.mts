import assert from 'node:assert/strict';
import { mock, test } from 'node:test';

const asked: string[] = [];
let answer = false;
mock.module('../../src/ui/app-dialog.ts', { namedExports: {
  appConfirm: async (_message: string, options: { title: string }) => { asked.push(options.title); return answer; },
  appChoice: async () => null, appAlert: async () => {}, appPrompt: async () => null, isAppDialogOpen: () => false,
} });
const { confirmPermissionChange } = await import('../../src/ui/permission-level.ts');

test('every move to a less safe level asks, every time; declining keeps the level', async () => {
  assert.equal(await confirmPermissionChange('manual', 'auto'), false);
  assert.equal(await confirmPermissionChange('auto', 'full'), false);
  answer = true;
  assert.equal(await confirmPermissionChange('manual', 'full'), true);
  assert.equal(await confirmPermissionChange('manual', 'full'), true);
  assert.deepEqual(asked, ['Switch to Auto?', 'Turn on Full access?', 'Turn on Full access?', 'Turn on Full access?']);
  asked.length = 0;
  assert.equal(await confirmPermissionChange('full', 'auto'), true);
  assert.deepEqual(asked, []);
});

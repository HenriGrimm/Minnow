/** What an agent is told about a workspace's added folders. */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { after, before, test } from 'node:test';
import { buildChatPreparation } from '../../scripts/build-headless-runner.mjs';
import { createChatPolicy } from '../../server/chats/policy.js';
import { prepareChatExecution, resolveChatPolicyInput } from '../../server/chats/preparation.js';

let base, main, api, composer;
before(async () => {
  base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'minnow-prep-folders-')));
  const { outfile } = await buildChatPreparation({ outfile: path.join(base, 'composer.mjs'), logLevel: 'error' });
  composer = await import(pathToFileURL(outfile).href);
  main = path.join(base, 'web'); api = path.join(base, 'api');
  await fs.mkdir(main); await fs.mkdir(api);
  await fs.writeFile(path.join(main, 'AGENTS.md'), 'Main rules.');
  await fs.writeFile(path.join(api, 'AGENTS.md'), 'Api rules.');
});
after(() => fs.rm(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

const slash = (value) => value.replaceAll('\\', '/');
function setup({ cli = false } = {}) {
  const chat = { id: 'chat', modeId: 'general', workspacePath: main, providerId: 'api', modelId: 'model' };
  const scope = { projectId: 'project', workspaceId: 'main', canonicalKey: main };
  const state = { folders: [], meta: { features: { contextDocumentsInjectionDefault: true } },
    transcript: { messages: [{ role: 'user', content: 'Task', commandId: 'command' }], meta: {} } };
  const adapters = {
    loadComposer: async () => composer,
    readSettings: async () => ({ meta: state.meta, tools: {}, rules: { version: 2, enabled: true, groups: [], rules: [] } }),
    listTools: async () => [{ type: 'function', function: { name: 'read_file', parameters: { type: 'object', properties: {} } } }],
    loadWorkAgents: async () => ({ agents: [], overrides: {} }),
    loadSubAgentTypes: async () => ({ enabled: true, defaultContextEnforcementPolicy: 'compact', types: {} }),
    loadPromptSources: async () => ({ builtinRaw: { 'base/default.full.md': '---\nid: default\nkind: base\nlabel: default\nversion: 1\n---\nBASE {{cwd}}' }, userRaw: {} }),
    readTranscript: async () => state.transcript, readProfile: async () => null, retrieveCodeMap: async () => '',
    isServerToolAvailable: async () => true, resolveModelContextLimit: async () => 32000,
  };
  const modelAdapters = {
    listProviders: async () => [{ id: 'api', enabled: true, apiKind: cli ? 'agent-cli-v1' : 'openai-v1' }],
    listModels: async () => [{ id: 'model' }], readCapabilities: async () => ({ models: {} }), modelAvailability: async () => ({ available: true }),
  };
  const command = { version: 1, commandId: 'command', chatId: 'chat', kind: 'send', message: 'Task', mode: 'auto', requestedAt: 1,
    provenance: { version: 1, actor: 'human', source: 'composer', kind: 'human_message' } };
  const execution = { executionId: 'execution', chatId: 'chat', captured: { modelSelection: { providerId: 'api', modelId: 'model' } } };
  return { state, prepare: () => prepareChatExecution({ command, execution, fence: { executionId: 'execution', epoch: 1, ownerId: 'o' } }, { adapters, modelAdapters,
    async resolveTarget() {
      const policy = createChatPolicy(await resolveChatPolicyInput(chat, scope, { adapters }));
      return { chat, scope, policy, currentPolicy: policy, workspaceFolders: state.folders };
    } }) };
}
const folder = (extra) => ({ id: 'api', name: 'api', path: api, isMain: false, ...extra });

test('a one-folder workspace is told nothing about folders', async () => {
  const { systemPrompt } = await setup().prepare();
  assert.doesNotMatch(systemPrompt, /Workspace folders|@api/);
  assert.match(systemPrompt, /### AGENTS\.md\n\nMain rules\./);
});

test('every folder is listed and its instructions are loaded under its own path', async () => {
  for (const cli of [false, true]) {
    const f = setup({ cli });
    f.state.folders = [folder()];
    const prepared = await f.prepare();
    const text = prepared.systemPrompt + (prepared.cliTurnContext ?? '');
    assert.ok(text.includes(`- \`@api\` — ${slash(api)}\n`), text);
    assert.ok(text.includes(`### ${slash(api)}/AGENTS.md\n\nApi rules.`));
    assert.ok(text.indexOf('Main rules.') < text.indexOf('Api rules.'), 'main first');
    assert.equal(prepared.cwd, main);
  }
});

test('a folder added later points at instructions the chat has not read', async () => {
  const f = setup();
  const first = await f.prepare();
  f.state.transcript = { meta: { injectedContext: first.contextBodies },
    messages: [{ role: 'user', content: 'Earlier', commandId: 'old' }, { role: 'assistant', content: 'Done' }, { role: 'user', content: 'Task', commandId: 'command' }] };
  f.state.folders = [folder(), folder({ id: 'gone', name: 'gone', path: path.join(base, 'gone') })];
  const { systemPrompt } = await f.prepare();
  assert.ok(systemPrompt.includes(`- \`@api\` — ${slash(api)}. Read AGENTS.md there before changing it`));
  assert.match(systemPrompt, /`@gone` — .*not available right now/);
});

test('shared folders say so, and the budget covers all folders together', async () => {
  const f = setup();
  f.state.folders = [folder({ shared: true })];
  assert.match((await f.prepare()).systemPrompt, /Shared with other chats: changes there need approval/);
  f.state.meta = { ...f.state.meta, contextDocuments: { maxTotalChars: 60 } };
  const small = (await f.prepare()).systemPrompt;
  assert.match(small, /Main rules\./);
  assert.doesNotMatch(small, /Api rules\./);
});

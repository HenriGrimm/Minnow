import assert from 'node:assert/strict';
import { afterEach, describe, test } from 'node:test';
import { evaluateGoal } from '../../src/chat/goal/evaluate.ts';
import type { ChatCompletionBody } from '../../src/api/chat.ts';
import type { ChatCompletionChunk } from '../../src/types.ts';
import {
  runGoalEvalAgent,
  setGoalEvalAgentImplForTests,
  setGoalEvalPortFactoryForTests,
} from '../../src/chat/goal/eval-agent.ts';
import { setGoalEvalConfigForTests, resetGoalEvalConfigCache } from '../../src/config/goal-eval-meta.ts';
import {
  createEmptyChatObject,
  flushScheduledSessionSaveForTests,
  setActiveGoal,
  setSessionStateForTests,
} from '../../src/state/sessions.ts';

const FIXED_CHAT_ID = '11111111-1111-1111-1111-111111111111';
const CONDITION = 'all unit tests pass';

function seedChat(providerId = 'lmstudio') {
  const chat = createEmptyChatObject('m1');
  chat.id = FIXED_CHAT_ID;
  chat.providerId = providerId;
  chat.modelId = 'test-model';
  setActiveGoal(chat, CONDITION);
  setSessionStateForTests({
    version: 3,
    activeId: chat.id,
    sidebarCollapsed: false,
    chats: [chat],
  });
  return chat;
}

const OPEN_CHUNK: ChatCompletionChunk = {
  choices: [{ message: { role: 'assistant', content: JSON.stringify({
    met: false, reason: 'Tests missing', remaining: [],
    checks: [{ requirement: CONDITION, status: 'open', method: 'tool', detail: 'Add tests', evidence: [] }],
  }) } }],
};

describe('runGoalEvalAgent', () => {
  afterEach(() => {
    setGoalEvalPortFactoryForTests(null);
    setGoalEvalAgentImplForTests(null);
    resetGoalEvalConfigCache();
    flushScheduledSessionSaveForTests();
    setSessionStateForTests(null);
  });

  test('uses goal-eval provider binding when configured', async () => {
    const chat = seedChat('chat-provider');
    setGoalEvalConfigForTests({
      modelId: 'eval-model',
      providerId: 'goal-eval-provider',
      maxTokens: 256,
      temperature: 0.1,
    });

    const seen: string[] = [];
    setGoalEvalPortFactoryForTests((providerId) => ({
      async complete(body: ChatCompletionBody, _signal?: AbortSignal) {
        seen.push(providerId ?? '');
        assert.equal(body.model, 'eval-model');
        return OPEN_CHUNK;
      },
    }));

    const controller = new AbortController();
    const result = await runGoalEvalAgent(chat, CONDITION, controller.signal);
    assert.equal(result.decision.reason, 'Tests missing');
    assert.deepEqual(seen, ['goal-eval-provider']);
  });

  test('falls back to chat provider when goal-eval provider is unset', async () => {
    const chat = seedChat('chat-provider');
    setGoalEvalConfigForTests({
      modelId: '',
      providerId: '',
      maxTokens: 256,
      temperature: 0.1,
    });

    const seen: string[] = [];
    setGoalEvalPortFactoryForTests((providerId) => ({
      async complete(_body: ChatCompletionBody, _signal?: AbortSignal) {
        seen.push(providerId ?? '');
        return OPEN_CHUNK;
      },
    }));

    const controller = new AbortController();
    const result = await runGoalEvalAgent(chat, CONDITION, controller.signal);
    assert.equal(result.decision.reason, 'Tests missing');
    assert.deepEqual(seen, ['chat-provider']);
  });

  test('rejects a reasoning-only verdict', async () => {
    const chat = seedChat('chat-provider');
    setGoalEvalConfigForTests({
      modelId: 'eval-model',
      providerId: '',
      maxTokens: 512,
      temperature: 0.1,
    });

    setGoalEvalPortFactoryForTests(() => ({
      async complete(_body: ChatCompletionBody, _signal?: AbortSignal) {
        return {
          choices: [
            {
              message: {
                role: 'assistant',
                content: '',
                reasoning_content: 'YES: condition satisfied.',
              },
            },
          ],
        };
      },
    }));

    const controller = new AbortController();
    const result = await runGoalEvalAgent(chat, CONDITION, controller.signal);
    assert.equal(result.decision.failed, true);
  });

  test('re-prompts when evaluator returns analysis without a checklist', async () => {
    const chat = seedChat('chat-provider');
    setGoalEvalConfigForTests({
      modelId: 'eval-model',
      providerId: '',
      maxTokens: 512,
      temperature: 0.1,
    });

    let calls = 0;
    setGoalEvalPortFactoryForTests(() => ({
      async complete(_body: ChatCompletionBody, _signal?: AbortSignal) {
        calls += 1;
        if (calls === 1) {
          return {
            choices: [
              {
                message: {
                  role: 'assistant',
                  content:
                    '- Nav: `h-[52px]` (matches `topbar-h: "52px"`), `bg-[var(--mn-bg)]`',
                },
              },
            ],
          };
        }
        return OPEN_CHUNK;
      },
    }));

    const controller = new AbortController();
    const result = await runGoalEvalAgent(chat, CONDITION, controller.signal);
    assert.equal(calls, 2);
    assert.equal(result.decision.reason, 'Tests missing');
  });
});

test('browser checks use the registered owner, label successful evidence and release the runtime', async t => {
  const { defaultToolConfig, setToolConfigForTests, setLocalServerAvailableForTests } = await import('../../src/tools/config.ts');
  const { applyRemoteToolSecurityMeta, resetToolSecurityMetaCache } = await import('../../src/config/tool-security-meta.ts');
  const { Window } = await import('happy-dom');
  const window = new Window();
  const before = { document: globalThis.document, window: globalThis.window, HTMLElement: globalThis.HTMLElement };
  Object.assign(globalThis, { window, document: window.document, HTMLElement: window.HTMLElement });
  t.after(() => { Object.assign(globalThis, before); });
  const chat = seedChat();
  chat.workspacePath = '/tmp/minnow-goal-browser';
  setToolConfigForTests(defaultToolConfig());
  setLocalServerAvailableForTests(true);
  applyRemoteToolSecurityMeta({ permissionLevel: 'full' });
  setGoalEvalConfigForTests({ providerId: '', modelId: '', maxTokens: 512, temperature: 0 });
  t.after(() => {
    resetToolSecurityMetaCache();
    setLocalServerAvailableForTests(false);
    setGoalEvalPortFactoryForTests(null);
    resetGoalEvalConfigCache();
    flushScheduledSessionSaveForTests();
    setSessionStateForTests(null);
  });
  const owners: unknown[] = [];
  const calls: string[] = [];
  let closed = 0;
  let registrationAvailable = true;
  t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? '{}'));
    if (url.endsWith('/register')) {
      if (!registrationAvailable) return new Response(null, { status: 503 });
      owners.push(body.runtimeOwner);
      return Response.json({ runtimeToken: 'test-run' });
    }
    if (url.endsWith('/unregister')) closed++;
    if (url === '/api/tools') {
      calls.push(body.name);
      owners.push(body.runtimeOwner);
      return Response.json({ result: body.name === 'browser_click' ? 'Clicked Save' : 'Saved' });
    }
    return Response.json({ guides: [], toolSecurity: { permissionLevel: 'full' } });
  });
  chat.activeGoal!.conditionText = 'Build a fully working UI';
  const transcript: string[] = [];
  setGoalEvalPortFactoryForTests(() => ({
    async complete(body) {
      transcript.push(String(body.messages.at(-1)?.content));
      const step = body.messages.filter(message => message.role === 'tool').length;
      const name = ['browser_click', 'browser_snapshot'][step];
      if (name) return { choices: [{ message: { content: '', tool_calls: [{
        type: 'function', id: 'call-' + step, function: { name, arguments: '{"tab_id":"tab-1","uid":"save"}' },
      }] } }] };
      return { choices: [{ message: { content: JSON.stringify({
        met: true, reason: 'Save works', remaining: [],
        checks: [{ requirement: 'Save', status: 'verified', method: 'interaction', detail: 'Saved appeared', evidence: [1, 2] }],
      }) } }] };
    },
  }));
  const result = await evaluateGoal(chat);
  assert.deepEqual(calls, ['browser_click', 'browser_snapshot', 'browser_click', 'browser_snapshot'], transcript.slice(1).join('\n'));
  assert.equal(owners.length, 6);
  assert.notDeepEqual(owners[0], owners[3]);
  assert.deepEqual(owners[4], owners[3]);
  assert.deepEqual(owners[5], owners[3]);
  assert.deepEqual(owners[1], owners[0]);
  assert.deepEqual(owners[2], owners[0]);
  assert.match(transcript[2], /Evidence 2/);
  assert.equal(result.met, true);
  assert.equal(closed, 2);
  registrationAvailable = false;
  const blocked = await evaluateGoal(chat);
  assert.equal(blocked.met, false);
  assert.equal(blocked.failed, true);
  assert.equal(calls.length, 4);
  assert.equal(blocked.reviews[0].tools.length, 0);
});

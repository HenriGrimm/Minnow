import '../tools/install-dom-before-imports.mts';
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, test } from 'node:test';
import { resetWorkspaceStateForTests } from '../../src/state/workspace.ts';
import { setSessionStateForTests, createEmptyChatObject } from '../../src/state/sessions.ts';

const FINANCE_WS = '/home/user/finance-app';
const CURRENT_WS = '/home/user/minnow';

/** @type {import('happy-dom').Window | undefined} */
let happyDomWindow: import('happy-dom').Window | undefined;
/** Send commands the client posted to the server engine. */
let commands: Array<{ chatId: string; body: Record<string, any> }> = [];

function stubCodeAppDom(doc: Document): void {
  const statsIds = [
    'stripTPS',
    'stripTTFT',
    'stripGen',
    'stripTotal',
    'stripCost',
    'barPrompt',
    'barCompletion',
    'cntPrompt',
    'cntCompletion',
    'iArch',
    'iQuant',
    'iCtx',
    'iStop',
    'statsStrip',
    'statsExpandBtn',
    'statsExpandPreview',
  ];
  doc.body.innerHTML = `
      <header class="topbar">
        <select id="modelSelect"><option value="test::model-a" selected>model-a</option></select>
        <input id="temperature" value="0.7" />
        <input id="maxTokens" value="4096" />
        <textarea id="systemPrompt"></textarea>
      </header>
      <main id="chatArea"></main>
      <div id="mainColumn"></div>
      <ul id="chatList"></ul>
      <textarea id="msgInput"></textarea>
      <button type="button" id="sendBtn"></button>
    `;
  for (const id of statsIds) {
    if (!doc.getElementById(id)) {
      doc.body.appendChild(Object.assign(doc.createElement('div'), { id }));
    }
  }
}

describe('applyCodeLaunchOptions', () => {
  beforeEach(async () => {
    const { Window } = await import('happy-dom');
    const win = new Window();
    happyDomWindow = win;
    const g = globalThis as typeof globalThis & {
      window: Window;
      document: Document;
      HTMLElement: typeof HTMLElement;
      fetch: typeof fetch;
    };
    g.window = win as unknown as Window & typeof globalThis.window;
    g.document = win.document;
    g.HTMLElement = win.HTMLElement;
    g.localStorage = win.localStorage;

    stubCodeAppDom(win.document);

    let workspacePath = CURRENT_WS;
    commands = [];
    g.fetch = (async (url: RequestInfo | URL, init?: RequestInit) => {
      const path = String(url);
      const command = /^\/api\/chats\/([^/]+)\/commands$/.exec(path);
      if (command) {
        const chatId = decodeURIComponent(command[1]!);
        commands.push({ chatId, body: JSON.parse(String(init?.body)) });
        return Response.json({ receipt: { chatId, commandId: `accepted-${commands.length}`, revision: commands.length, state: 'accepted' } });
      }
      if (path === '/api/config/sessions') return Response.json({ ok: true, revision: 1 });
      if (path.endsWith('/api/skills/debug')) {
        return Response.json({ skill: { id: 'debug', label: 'Debug', source: 'builtin', body: 'Investigate the issue and verify the cause.' } });
      }
      if (path.includes('/api/workspace') && init?.method === 'PUT') {
        const body = JSON.parse(String(init.body)) as { path: string };
        workspacePath = body.path;
        return {
          ok: true,
          json: async () => ({
            path: workspacePath,
            label: workspacePath.split('/').pop(),
            isDefault: false,
          }),
        } as Response;
      }
      if (path.includes('/api/workspace')) {
        return {
          ok: true,
          json: async () => ({
            path: workspacePath,
            label: workspacePath.split('/').pop(),
            isDefault: false,
          }),
        } as Response;
      }
      return { ok: false, status: 503, json: async () => ({ error: 'offline' }), text: async () => 'offline' } as Response;
    }) as typeof fetch;

    await (await import('../../src/skills/client.ts')).refreshSkillCatalog();
    resetWorkspaceStateForTests();
    const { setWorkspaceFromServer } = await import('../../src/state/workspace.ts');
    setWorkspaceFromServer({
      path: CURRENT_WS,
      label: 'minnow',
      isDefault: false,
    });

    setSessionStateForTests({
      version: 5,
      activeId: 'chat-existing',
      sidebarCollapsed: false,
      lastActiveChatIdByWorkspace: {},
      lastActiveChatIdByApp: {},
      chats: [
        {
          ...createEmptyChatObject('model-a'),
          id: 'chat-existing',
          name: 'Existing',
          workspacePath: CURRENT_WS,
          modeId: 'build',
        },
      ],
    });

    const { resetInstancesForTests } = await import('../../src/os/instances.ts');
    resetInstancesForTests();
  });

  afterEach(async () => {
    const appState = await import('../../src/app-state.ts');
    for (const controller of appState.abortByChatId.values()) {
      controller.abort();
    }
    appState.abortByChatId.clear();
    appState.setStreaming(false);
    happyDomWindow?.close();
    happyDomWindow = undefined;
    setSessionStateForTests(null);
    await (await import('../../src/skills/client.ts')).refreshSkillCatalog();
    resetWorkspaceStateForTests();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

  test('switches workspace without sending for navigation-only launch', async () => {
    const { applyCodeLaunchOptions } = await import('../../src/os/code-launch.ts');

    await applyCodeLaunchOptions({
      workspacePath: FINANCE_WS,
      autoRun: false,
    });

    const { getWorkspacePath } = await import('../../src/state/workspace.ts');
    assert.equal(getWorkspacePath(), FINANCE_WS);

    const input = document.getElementById('msgInput') as HTMLTextAreaElement;
    assert.equal(input.value, '');
  });

  test('does not switch when launch path is the same folder with different spelling', async () => {
    const { applyCodeLaunchOptions } = await import('../../src/os/code-launch.ts');

    await applyCodeLaunchOptions({
      workspacePath: `${CURRENT_WS}/`,
      autoRun: false,
    });

    const { getWorkspacePath } = await import('../../src/state/workspace.ts');
    assert.equal(getWorkspacePath(), CURRENT_WS);
  });

  test('switches workspace, starts the debug skill, and preserves the seed', async () => {
    const { applyCodeLaunchOptions } = await import('../../src/os/code-launch.ts');
    await applyCodeLaunchOptions({
      seed: 'Find bugs in the finance app',
      modeId: 'debug',
      workspacePath: FINANCE_WS,
      autoRun: true,
    });

    const { getWorkspacePath } = await import('../../src/state/workspace.ts');
    assert.equal(getWorkspacePath(), FINANCE_WS);

    const { getActiveChat } = await import('../../src/state/sessions.ts');
    const chat = getActiveChat();
    assert.equal(chat.modeId, 'build');
    assert.equal(chat.pinnedSkill?.id, 'debug');
    assert.notEqual(chat.id, 'chat-existing');

    const input = document.getElementById('msgInput') as HTMLTextAreaElement;
    const inComposer = input.value;
    const inHistory = chat.history.some(
      (m) => m.role === 'user' && typeof m.content === 'string' && m.content.includes('Find bugs in the finance app'),
    );
    const sent = commands.some(command => command.chatId === chat.id && String(command.body.text).includes('Find bugs in the finance app'));
    assert.ok(
      inComposer === 'Find bugs in the finance app' || inHistory || sent,
      'seed should remain in the composer or reach the server after the send attempt',
    );
  });

  test('sending an issue sends its ticket snapshot to the server without staging composer text', async () => {
    const { addIssue, setIssuesStateForTests } = await import('../../src/state/issues-store.ts');
    const { runIssueForegroundChat } = await import('../../src/chat/issues/pipeline.ts');
    setIssuesStateForTests({ version: 2, schemaRevision: 3, nextId: 1, issues: [] });
    try {
      const issue = addIssue({
        title: 'Formatted issue', description: '## Context\n\n![Screenshot](/api/issues/attachments?key=draft%2Fimage.png)',
        workspacePath: CURRENT_WS,
      });
      const input = document.getElementById('msgInput') as HTMLTextAreaElement;
      const composerValues: string[] = [];
      input.addEventListener('input', () => composerValues.push(input.value));
      window.location.hash = '#/app/issues';
      const result = await runIssueForegroundChat(issue.id, 'build');
      assert.equal(result.ok, true);
      assert.equal(window.location.hash, '#/app/issues', 'Send to chat must keep the Issues app foregrounded');
      const { getActiveChat } = await import('../../src/state/sessions.ts');
      assert.equal(commands.length, 1);
      assert.equal(commands[0]!.chatId, getActiveChat().id);
      const sent = commands[0]!.body.intent?.issue;
      assert.equal(sent?.id, issue.id);
      assert.equal(sent?.description, issue.description);
      assert.equal(sent?.workspacePath, CURRENT_WS);
      assert.ok(composerValues.every((value) => value === ''), 'issue context must never be staged as composer text');
      assert.equal((document.getElementById('msgInput') as HTMLTextAreaElement).value, '');
      assert.equal(getActiveChat().composerDraft, undefined);
    } finally {
      setIssuesStateForTests(null);
    }
  });

  for (const issueHandoff of [false, true]) {
    test(issueHandoff ? 'keeps issue context out of the composer during managed worktree setup' : 'shows the seed while managed worktree setup is still pending', async () => {
      const { setLocalServerAvailableForTests } = await import('../../src/tools/config.ts');
      setLocalServerAvailableForTests(true);
      const g = globalThis as typeof globalThis & { fetch: typeof fetch };
      const previousFetch = g.fetch;
      let worktreeRequested = false;
      let finishWorktree: (() => void) | undefined;

      g.fetch = (async (url: RequestInfo | URL, init?: RequestInit) => {
        if (String(url).includes('/api/worktree') && init?.method === 'POST') {
          worktreeRequested = true;
          return new Promise<Response>((resolve) => {
            finishWorktree = () => resolve({
              ok: true,
              json: async () => ({
                ok: true,
                path: '/home/user/.minnow/worktrees/chat-seed',
                branch: 'seed-chat',
              }),
            } as Response);
          });
        }
        return previousFetch(url, init);
      }) as typeof fetch;

      const { applyCodeLaunchOptions } = await import('../../src/os/code-launch.ts');
      const launch = applyCodeLaunchOptions({
        seed: 'Fix the checkout race',
        modeId: 'debug',
        autoRun: true,
        issue: issueHandoff ? {
          id: 'MIN-1', type: 'bug', title: 'Checkout race', description: 'Fix the checkout race',
          status: 'in_progress', priority: 'high', labels: [], workspacePath: CURRENT_WS,
        } : undefined,
        codeRefs: issueHandoff ? [{ path: 'src/checkout.ts', startLine: 2, endLine: 4, text: 'checkout();' }] : undefined,
        runTarget: {
          kind: 'create',
          name: 'seed-chat',
          startPoint: 'HEAD',
          checkoutExisting: false,
        },
      });

      for (let i = 0; i < 20 && !worktreeRequested; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 0));
      }

      assert.equal(worktreeRequested, true);
      assert.equal(
        (document.getElementById('msgInput') as HTMLTextAreaElement).value,
        issueHandoff ? '' : 'Fix the checkout race',
      );

      finishWorktree?.();
      await launch;
      if (issueHandoff) {
        assert.equal(commands.length, 1);
        assert.equal(commands[0]!.body.intent?.issue?.id, 'MIN-1');
        assert.ok(String(commands[0]!.body.text).includes('checkout();'), 'programmatic send retains code references');
        assert.equal((document.getElementById('msgInput') as HTMLTextAreaElement).value, '');
        const { getPendingAttachments } = await import('../../src/attachments/store.ts');
        assert.equal(getPendingAttachments().length, 0, 'issue references do not leak into the composer');
      }
      g.fetch = previousFetch;
      setLocalServerAvailableForTests(false);
    });
  }

  test('restoreCodeSessionOnForeground switches off desktop assistant chat', async () => {
    const CHATS_WS = '/home/user/.minnow/chats';
    const { resetChatsWorkspacePathCache } = await import('../../src/lib/chats-workspace.ts');
    resetChatsWorkspacePathCache();

    const g = globalThis as typeof globalThis & { fetch: typeof fetch };
    const prevFetch = g.fetch;
    g.fetch = (async (url: RequestInfo | URL) => {
      const path = String(url);
      if (path.endsWith('/api/skills/debug')) {
        return Response.json({ skill: { id: 'debug', label: 'Debug', source: 'builtin', body: 'Investigate the issue and verify the cause.' } });
      }
      if (path.includes('/api/chats-workspace')) {
        return {
          ok: true,
          json: async () => ({ path: CHATS_WS, fileCount: 0 }),
        } as Response;
      }
      return prevFetch(url);
    }) as typeof fetch;

    setSessionStateForTests({
      version: 5,
      activeId: 'assistant-chat',
      sidebarCollapsed: false,
      lastActiveChatIdByWorkspace: { [CURRENT_WS]: 'chat-existing' },
      lastActiveChatIdByApp: { chat: 'assistant-chat' },
      chats: [
        {
          ...createEmptyChatObject('model-a'),
          id: 'chat-existing',
          name: 'Project thread',
          workspacePath: CURRENT_WS,
          modeId: 'build',
          history: [{ role: 'user', content: 'Code workspace hello' }],
        },
        {
          ...createEmptyChatObject('model-a'),
          id: 'assistant-chat',
          name: 'Desktop hello',
          workspacePath: CHATS_WS,
          modeId: 'general',
          history: [
            { role: 'user', content: 'Hello' },
            { role: 'assistant', content: 'Hello! How can I help you today?' },
          ],
        },
      ],
    });

    const { restoreCodeSessionOnForeground } = await import('../../src/os/code-launch.ts');
    await restoreCodeSessionOnForeground();

    const { getActiveChat } = await import('../../src/state/sessions.ts');
    assert.equal(getActiveChat().id, 'chat-existing');
    assert.match(document.getElementById('chatArea')?.textContent ?? '', /Code workspace hello/);
    assert.doesNotMatch(
      document.getElementById('chatArea')?.textContent ?? '',
      /How can I help you today/,
    );

    g.fetch = prevFetch;
    resetChatsWorkspacePathCache();
  });

  test('switchChat paints Code transcript when desktop chat state is still active', async () => {
    const CHATS_WS = '/home/user/.minnow/chats';
    const { resetChatsWorkspacePathCache } = await import('../../src/lib/chats-workspace.ts');
    const { launchInstance, resetInstancesForTests } = await import('../../src/os/instances.ts');
    resetChatsWorkspacePathCache();

    const g = globalThis as typeof globalThis & { fetch: typeof fetch };
    const prevFetch = g.fetch;
    g.fetch = (async (url: RequestInfo | URL) => {
      const path = String(url);
      if (path.endsWith('/api/skills/debug')) {
        return Response.json({ skill: { id: 'debug', label: 'Debug', source: 'builtin', body: 'Investigate the issue and verify the cause.' } });
      }
      if (path.includes('/api/chats-workspace')) {
        return {
          ok: true,
          json: async () => ({ path: CHATS_WS, fileCount: 0 }),
        } as Response;
      }
      return prevFetch(url);
    }) as typeof fetch;

    document.body.insertAdjacentHTML(
      'beforeend',
      '<div id="desktopChatCol"></div>',
    );

    setSessionStateForTests({
      version: 5,
      activeId: 'assistant-chat',
      sidebarCollapsed: false,
      lastActiveChatIdByWorkspace: { [CURRENT_WS]: 'chat-existing' },
      lastActiveChatIdByApp: { chat: 'assistant-chat' },
      chats: [
        {
          ...createEmptyChatObject('model-a'),
          id: 'chat-existing',
          name: 'Project thread',
          workspacePath: CURRENT_WS,
          modeId: 'build',
          history: [{ role: 'user', content: 'Code workspace hello' }],
        },
        {
          ...createEmptyChatObject('model-a'),
          id: 'assistant-chat',
          name: 'Desktop hello',
          workspacePath: CHATS_WS,
          modeId: 'general',
          history: [{ role: 'user', content: 'Hello' }],
        },
      ],
    });

    launchInstance('code');

    const { switchChat } = await import('../../src/ui/sidebar.ts');
    switchChat('chat-existing');

    const { getActiveChat } = await import('../../src/state/sessions.ts');
    assert.equal(getActiveChat().id, 'chat-existing');
    assert.match(document.getElementById('chatArea')?.textContent ?? '', /Code workspace hello/);
    assert.equal(document.getElementById('desktopChatCol')?.textContent?.trim() ?? '', '');

    g.fetch = prevFetch;
    resetChatsWorkspacePathCache();
    resetInstancesForTests();
  });

  test('restoreCodeSessionOnForeground keeps an explicit workspace chat selection', async () => {
    setSessionStateForTests({
      version: 5,
      activeId: 'chat-other',
      sidebarCollapsed: false,
      lastActiveChatIdByWorkspace: { [CURRENT_WS]: 'chat-existing' },
      lastActiveChatIdByApp: {},
      chats: [
        {
          ...createEmptyChatObject('model-a'),
          id: 'chat-existing',
          name: 'Existing',
          workspacePath: CURRENT_WS,
          modeId: 'build',
          history: [{ role: 'user', content: 'Old remembered thread' }],
        },
        {
          ...createEmptyChatObject('model-a'),
          id: 'chat-other',
          name: 'Other',
          workspacePath: CURRENT_WS,
          modeId: 'build',
          history: [{ role: 'user', content: 'Selected from overview' }],
        },
      ],
    });

    const { restoreCodeSessionOnForeground } = await import('../../src/os/code-launch.ts');
    await restoreCodeSessionOnForeground();

    const { getActiveChat } = await import('../../src/state/sessions.ts');
    assert.equal(getActiveChat().id, 'chat-other');
    assert.match(document.getElementById('chatArea')?.textContent ?? '', /Selected from overview/);
    assert.doesNotMatch(
      document.getElementById('chatArea')?.textContent ?? '',
      /Old remembered thread/,
    );
  });
  test('returning to an unchanged Code chat preserves nodes, disclosures and scroll', async () => {
    const { getActiveChat } = await import('../../src/state/sessions.ts');
    const chat = getActiveChat();
    chat.history = [{ role: 'user', content: 'Keep this view' }, { role: 'assistant', content: 'An answer' }];
    const { restoreCodeSessionOnForeground } = await import('../../src/os/code-launch.ts');
    await restoreCodeSessionOnForeground();
    const area = document.getElementById('chatArea')!;
    const row = area.querySelector('.msg.user');
    const detail = document.createElement('details');
    detail.open = true;
    area.append(detail);
    area.scrollTop = 175;
    await restoreCodeSessionOnForeground();
    assert.equal(area.querySelector('.msg.user'), row);
    assert.equal(area.contains(detail), true);
    assert.equal(detail.open, true);
    assert.equal(area.scrollTop, 175);
  });

  test('Code restoration replaces stale or externally removed transcripts', async () => {
    const { getActiveChat, touchChat } = await import('../../src/state/sessions.ts');
    const chat = getActiveChat();
    chat.history = [{ role: 'user', content: 'Original' }];
    const { restoreCodeSessionOnForeground } = await import('../../src/os/code-launch.ts');
    await restoreCodeSessionOnForeground();
    chat.history[0] = { role: 'user', content: 'Updated' };
    touchChat(chat);
    await restoreCodeSessionOnForeground();
    const area = document.getElementById('chatArea')!;
    assert.match(area.textContent ?? '', /Updated/);
    area.replaceChildren(document.createElement('section'));
    await restoreCodeSessionOnForeground();
    assert.match(area.textContent ?? '', /Updated/);
  });

});

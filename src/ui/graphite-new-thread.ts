import '../styles/graphite-new-thread.css';
import { isReviewStatus, isTriageStatus } from '../issues/taxonomy';
import { isPairedDevice } from '../api/session-token';
import { openNotificationTarget } from '../notifications/navigate';
import { getNotifications, subscribeNotifications } from '../notifications/store';
import { launchApp } from '../os/router';
import { subscribeIssuesChanges } from '../state/issues-events';
import { collectIssues, getOpenIssueStatuses, isIssuesStoreLoaded } from '../state/issues-store';
import { getIssuesTaxonomySync } from '../state/issues-taxonomy-store';
import { getWorkspaceLabel, getWorkspacePath } from '../state/workspace';
import { getActiveChat } from '../state/sessions';
import { isHubMounted, teardownHub } from './hub';
import { createIcon } from './icon';
import { createNewChatWorkspaceButton } from './new-chat-workspace-menu';

export function mountGraphiteNewThread(): (visible: boolean) => void {
  const main = document.getElementById('mainColumn');
  if (!main) return () => undefined;
  if (isHubMounted()) teardownHub();
  const composer = main.querySelector(':scope > .input-bar');
  if (!composer) return () => undefined;
  const intro = document.createElement('section');
  intro.className = 'graphite-new-thread__intro';
  const heading = document.createElement('h2');
  heading.textContent = 'What should we build?';
  const workspace = document.createElement('p');
  const workspaceName = document.createElement('span');
  const workspaceButton = createNewChatWorkspaceButton([workspaceName, createIcon('chevronDown', { size: 12 })]);
  const importButton = button('Import chats', () => {
    void import('./chat-import').then(module => module.openChatImport())
      .catch(() => import('./toast').then(({ showToast }) => showToast('The import window could not open. Try again.', 'error')));
  });
  importButton.className = 'graphite-new-thread__import';
  importButton.prepend(createIcon('download', { size: 12 }));
  intro.append(heading, workspace);

  const context = document.createElement('div');
  context.className = 'graphite-new-thread__context';
  const ready = document.createElement('section');
  ready.className = 'graphite-new-thread__ready';
  const recent = document.createElement('section');
  context.append(ready, recent);
  composer.before(intro);
  const metrics = main.querySelector('#statsStrip');
  (metrics ?? composer).after(context);

  function button(label: string, run: () => void): HTMLButtonElement {
    const control = document.createElement('button');
    control.type = 'button';
    control.textContent = label;
    control.addEventListener('click', run);
    return control;
  }
  function empty(container: HTMLElement, text: string): void {
    const message = document.createElement('p');
    message.textContent = text;
    container.append(message);
  }
  function refresh(): void {
    if (!main?.classList.contains('graphite-new-thread')) return;
    const path = getWorkspacePath();
    const label = getWorkspaceLabel() || 'Workspace';
    // An empty Lead chat explains itself instead of the ordinary new-chat prompt.
    const lead = getActiveChat()?.lead?.version === 1;
    heading.textContent = lead ? 'What should the Lead take on?' : 'What should we build?';
    if (lead) workspace.textContent = `${label} Lead manages issues, reviews changes and assigns work to chats.`;
    else {
      workspaceName.textContent = label;
      workspaceButton.setAttribute('aria-label', `Workspace: ${label}. Switch workspace`);
      workspaceButton.title = path;
      // Chats of other apps can only be read by the person at this computer.
      importButton.hidden = isPairedDevice();
      if (workspaceButton.parentElement !== workspace) workspace.replaceChildren(workspaceButton, importButton);
    }
    const readyHeading = document.createElement('div');
    readyHeading.className = 'graphite-new-thread__section-title';
    const readyTitle = document.createElement('h3');
    readyTitle.textContent = 'Ready to pick up';
    readyHeading.append(readyTitle, button('All issues', () => launchApp('issues')));
    ready.replaceChildren(readyHeading);
    const taxonomy = getIssuesTaxonomySync();
    const open = getOpenIssueStatuses();
    const issues = (isIssuesStoreLoaded() ? collectIssues({ workspacePath: path }) : []).filter(issue => open.includes(issue.status) &&
      !isTriageStatus(taxonomy, issue.status) && !isReviewStatus(taxonomy, issue.status) &&
      !issue.chatIds?.length && !issue.boardChatId && !issue.agent).slice(0, 3);
    if (issues.length) {
      const list = document.createElement('ul');
      list.className = 'graphite-new-thread__issue-list';
      list.setAttribute('role', 'list');
      for (const issue of issues) {
        const row = document.createElement('a');
        row.href = `#/app/issues/${encodeURIComponent(issue.id)}`;
        const code = document.createElement('code');
        code.textContent = issue.id;
        code.title = issue.id;
        const title = document.createElement('span');
        title.textContent = issue.title;
        row.append(code, title, createIcon('chevronRight', { size: 14 }));
        const item = document.createElement('li');
        item.append(row);
        list.append(item);
      }
      ready.append(list);
    } else {
      empty(ready, 'No issues ready to pick up.');
    }

    const recentTitle = document.createElement('h3');
    recentTitle.textContent = 'Since you left';
    recent.replaceChildren(recentTitle);
    const notifications = getNotifications().filter(item => !item.read &&
      (!item.workspacePath || item.workspacePath === path)).slice(0, 3);
    for (const item of notifications) {
      const row = button(item.title, () => void openNotificationTarget(item));
      row.prepend(createIcon('bell', { size: 14 }));
      recent.append(row);
    }
    if (!notifications.length) empty(recent, 'No unread activity.');
  }

  subscribeNotifications(refresh);
  subscribeIssuesChanges(refresh);
  return visible => {
    main.classList.toggle('graphite-new-thread', visible);
    intro.hidden = context.hidden = !visible;
    if (visible) refresh();
  };
}

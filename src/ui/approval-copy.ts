/**
 * Words on approval prompts, shared by the docked approval card and the
 * server chat request panel so both layouts offer the same three choices.
 */

import { getToolAction } from './tool-call-presentation';

export const ALLOW_ONCE_LABEL = 'Allow once';
export const ALLOW_FOR_CHAT_LABEL = 'Allow for this chat';
export const DENY_LABEL = 'Deny';

export function approvalKeyHint(hasChatGrant: boolean): string {
  return hasChatGrant ? '↵ allow once · 2 allow for this chat · esc deny' : '↵ allow once · esc deny';
}

/** `execute_command` → "Run"; `mcp__github__create_issue` → "create issue (github)". */
export function approvalToolName(toolName: string): string {
  const parts = toolName.split('__');
  if (parts.length >= 3 && (parts[0] === 'mcp' || parts[0] === 'plugin')) {
    return `${parts.slice(2).join(' ').replace(/_/g, ' ')} (${parts[1]})`;
  }
  return getToolAction(toolName);
}

/** The grant's label, with `backticked` command names set as code and a bare tool id as its action. */
function grantLabelNodes(grant: { key: string; label: string }): Array<Node | string> {
  if (grant.key === `tool:${grant.label}`) return [`“${approvalToolName(grant.label)}”`];
  return grant.label.split(/`([^`]+)`/).map((part, index) => {
    if (index % 2 === 0) return part;
    const code = document.createElement('code');
    code.textContent = part;
    return code;
  }).filter((part) => part !== '');
}

/** "Allow for this chat skips this prompt for `npm` commands." */
export function createGrantCaption(grant: { key: string; label: string }, className: string): HTMLElement {
  const note = document.createElement('p');
  note.className = className;
  note.append('Allow for this chat skips this prompt for ', ...grantLabelNodes(grant), '.');
  return note;
}

/** Import chats: pick chats of Claude Code or Codex on this computer, or a chat file. */
import '../styles/chat-import.css';
import { importChatFile, importChats, listImportableChats, type ImportableChat, type ImportOutcome } from '../api/chat-import';
import { CLAUDE_PROJECT_REQUEST, checkoutName } from './chat-import-text';
import { readDefaultModelBinding } from '../models/selection';
import { formatRelativeTime } from '../notifications/preview';
import { findChatById, refreshSessionsFromServer } from '../state/sessions';
import { createBadge } from './components/badge';
import { createButton, setButtonLabel } from './components/button';
import { openDialog, type DialogHandle } from './components/dialog';
import { createCheckbox, createSelect, createTextInput } from './components/field';
import { createSegmentedControl } from './components/segmented';
import { showToast } from './toast';

type Source = ImportableChat['source'] | 'project';
const APP_NAMES = { claude: 'Claude Code', codex: 'Codex' } as const;

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

const message = (error: unknown): string => error instanceof Error ? error.message : 'The import failed. Try again.';
const openChat = async (chatId: string) => (await import('../os/chat-launch')).launchCodeWithChat(chatId);

let current: DialogHandle | null = null;

export function openChatImport(): void {
  if (current) return;

  let chats: ImportableChat[] | null = null;
  let loadError = '';
  let source: Source = 'claude';
  let query = '';
  let scope: 'project' | 'all' = 'project';
  let file: File | null = null;
  let lead = false;
  const selected = new Set<string>();

  const body = el('div', 'chat-import');
  const tabs = createSegmentedControl({
    ariaLabel: 'Import from', value: source,
    options: [{ value: 'claude', label: 'Claude Code' }, { value: 'codex', label: 'Codex' }, { value: 'project', label: 'Claude project' }],
    onChange: value => { source = value as Source; selected.clear(); file = null; showDefaultScope(); render(); },
  });

  // ── Chats on this computer ──
  const listView = el('div', 'chat-import__view');
  const filters = el('div', 'chat-import__filters');
  const search = createTextInput({ type: 'search', placeholder: 'Search chats', ariaLabel: 'Search chats', onInput: value => { query = value; renderList(); } });
  const scopeSelect = createSelect({
    ariaLabel: 'Show chats from', value: scope,
    options: [{ value: 'project', label: 'This project' }, { value: 'all', label: 'All projects' }],
    onChange: value => { scope = value as typeof scope; selected.clear(); renderList(); renderFooter(); },
  });
  filters.append(search, scopeSelect);
  const all = createCheckbox({ label: 'Select all', className: 'chat-import__all', onChange: checked => {
    for (const chat of shown()) if (!chat.chatId) { if (checked) selected.add(chat.id); else selected.delete(chat.id); }
    if (checked) file = null;
    renderList(); renderFooter();
  } });
  const list = el('ul', 'chat-import__list');
  const empty = el('div', 'chat-import__empty');
  listView.append(filters, all.root, list, empty);

  // ── A project on claude.ai ──
  const projectView = el('ol', 'chat-import__steps');
  const copy = createButton({ label: 'Copy the request', icon: 'copy', size: 'sm', onClick: async () => {
    const { copyTextToClipboard } = await import('./terminal-copy-shortcut');
    try { await copyTextToClipboard(CLAUDE_PROJECT_REQUEST); showToast('Request copied'); }
    catch { showToast('The request could not be copied.', 'error'); }
  } });
  const choose = createButton({ label: 'Choose the file…', size: 'sm', onClick: () => picker.click() });
  const step = (text: string, control?: HTMLElement) => {
    const item = el('li');
    item.append(el('p', undefined, text));
    if (control) item.append(control);
    return item;
  };
  projectView.append(
    step('Copy this request and send it in the project’s chat on claude.ai.', copy),
    step('Claude writes the chat, the project’s instructions and its notes to a file. Download it.'),
    step('Choose the downloaded file here.', choose),
  );

  const picker = el('input');
  picker.type = 'file';
  picker.accept = '.jsonl,.zst';
  picker.hidden = true;
  picker.addEventListener('change', () => {
    file = picker.files?.[0] ?? null;
    picker.value = '';
    selected.clear();
    render();
  });
  const errorLine = el('p', 'chat-import__error');
  errorLine.setAttribute('role', 'alert');
  errorLine.hidden = true;
  body.append(tabs.root, listView, projectView, picker, errorLine);

  const dialog = openDialog({
    title: 'Import chats', size: 'lg', className: 'chat-import-dialog', body,
    actions: [
      { id: 'cancel', label: 'Cancel' },
      { id: 'import', label: 'Import', variant: 'primary', run: runImport },
    ],
    onClose: () => { current = null; },
  });
  current = dialog;
  const importButton = dialog.footer.querySelector<HTMLButtonElement>('[data-dialog-action="import"]')!;
  const leadBox = createCheckbox({ label: 'Make it this project’s Lead', onChange: checked => { lead = checked; } });
  leadBox.root.title = 'The Lead manages issues and hands work to other chats. A Lead you already have stays as an ordinary chat.';
  const fileButton = createButton({ label: 'Choose a file…', variant: 'ghost', onClick: () => picker.click() });
  const extras = el('div', 'chat-import__extras');
  extras.append(fileButton, leadBox.root);
  dialog.footer.prepend(extras);

  function shown(): ImportableChat[] {
    const words = query.toLowerCase().split(/\s+/).filter(Boolean);
    return (chats ?? []).filter(chat => chat.source === source && (scope === 'all' || chat.inProject) &&
      words.every(word => `${chat.title} ${chat.cwd}`.toLowerCase().includes(word)));
  }

  /** Start with this project's chats, unless the app has none here. */
  function showDefaultScope(): void {
    scope = chats?.some(chat => chat.source === source && chat.inProject) ? 'project' : 'all';
    scopeSelect.value = scope;
  }

  function row(chat: ImportableChat): HTMLLIElement {
    const item = el('li', 'chat-import__row');
    const text = el('span', 'chat-import__text');
    const title = el('span', 'chat-import__title', chat.title);
    title.title = chat.title;
    const detail = el('span', 'chat-import__detail', `${scope === 'all' && chat.cwd ? `${checkoutName(chat.cwd)} · ` : ''}${formatRelativeTime(chat.updatedAt)}`);
    detail.title = chat.cwd;
    text.append(title, detail);
    if (chat.chatId) {
      const chatId = chat.chatId;
      item.classList.add('is-imported');
      item.append(text, createBadge({ label: 'In Minnow' }), createButton({ label: 'Open', size: 'sm', variant: 'ghost', onClick: () => { dialog.close(); void openChat(chatId); } }));
      return item;
    }
    const label = el('label', 'chat-import__pick');
    const box = el('input', 'mn-checkbox__input');
    box.type = 'checkbox';
    box.checked = selected.has(chat.id);
    box.addEventListener('change', () => {
      if (box.checked) { selected.add(chat.id); file = null; } else selected.delete(chat.id);
      syncAll(); renderFooter();
    });
    label.append(box, text);
    item.append(label);
    return item;
  }

  function syncAll(): void {
    const open = shown().filter(chat => !chat.chatId), picked = open.filter(chat => selected.has(chat.id)).length;
    all.input.checked = open.length > 0 && picked === open.length;
    all.input.indeterminate = picked > 0 && picked < open.length;
    all.root.hidden = open.length < 2;
  }

  function renderList(): void {
    const rows = shown();
    list.replaceChildren(...rows.map(row));
    list.hidden = rows.length === 0;
    empty.hidden = rows.length > 0;
    syncAll();
    if (rows.length) return;
    const app = source === 'project' ? '' : APP_NAMES[source];
    const title = loadError ? 'The chats could not be loaded' : !chats ? 'Looking for chats…'
      : query ? 'No chats match' : scope === 'project' ? `No ${app} chats in this project` : `No ${app} chats on this computer`;
    const hint = loadError || (!chats ? '' : query ? 'Try another word, or search all projects.'
      : scope === 'project' ? 'Look in all projects instead.' : 'If they are on another computer, choose a chat file.');
    empty.replaceChildren(el('p', 'chat-import__empty-title', title), ...(hint ? [el('p', undefined, hint)] : []));
    if (loadError) empty.append(createButton({ label: 'Try again', size: 'sm', onClick: () => void load() }));
  }

  function renderFooter(): void {
    const count = file ? 1 : selected.size;
    importButton.disabled = count === 0;
    setButtonLabel(importButton, count > 1 ? `Import ${count} chats` : 'Import');
    leadBox.root.hidden = count !== 1;
    const name = file?.name;
    fileButton.hidden = source === 'project';
    setButtonLabel(fileButton, name ?? 'Choose a file…');
    setButtonLabel(choose, name ?? 'Choose the file…');
  }

  function render(): void {
    listView.hidden = source === 'project';
    projectView.hidden = source !== 'project';
    errorLine.hidden = true;
    if (source !== 'project') renderList();
    renderFooter();
  }

  async function load(): Promise<void> {
    loadError = ''; chats = null; renderList();
    try { chats = await listImportableChats(); }
    catch (error) { loadError = message(error); }
    if (source === 'project') return;
    // Open on the app used last.
    if (chats?.length && !selected.size && !file && !query) {
      source = (chats.find(chat => chat.inProject) ?? chats[0]).source;
      tabs.setValue(source, { silent: true });
    }
    showDefaultScope();
    render();
  }

  async function runImport(): Promise<boolean> {
    const makeLead = lead && (file !== null || selected.size === 1);
    errorLine.hidden = true;
    let outcome: ImportOutcome;
    try {
      const model = readDefaultModelBinding();
      outcome = file ? await importChatFile(file, model) : await importChats([...selected], model);
    } catch (error) { return fail(message(error)); }
    const { imported, failed } = outcome;
    if (!imported.length) return fail(failed.length === 1 ? failed[0].error : 'None of these chats could be read.');
    // A save already on its way makes a refresh stand back; the chats are there after the next one.
    for (let tries = 0; tries < 10; tries += 1) {
      await refreshSessionsFromServer().catch(() => undefined);
      if (imported.every(chat => findChatById(chat.chatId))) break;
      await new Promise(resolve => setTimeout(resolve, 300));
    }
    (await import('./sidebar')).renderSidebar();
    if (failed.length) showToast(`${imported.length} imported. ${failed.length} could not be read: ${failed.map(chat => chat.title || 'Untitled chat').join(', ')}`, 'error');
    else if (imported.length > 1) showToast(`${imported.length} chats imported`);
    if (imported.length === 1) {
      const chat = findChatById(imported[0].chatId);
      if (makeLead && chat) await (await import('./lead-start')).makeMainLead(chat);
      void openChat(imported[0].chatId);
    }
    return true;
  }

  function fail(text: string): false {
    errorLine.textContent = text;
    errorLine.hidden = false;
    return false;
  }

  render();
  void load();
}

import { createIcon } from './icon';
import { getToolIcon } from './tool-call-presentation';

// Keep every original call in place: streaming, history actions and screenshot
// galleries address those nodes directly. Only successful text reads can fold.
function readId(row: HTMLElement): string | undefined {
  if (!row.dataset.readChatId || row.hidden || row.hasAttribute('aria-busy')
    || !row.classList.contains('tool-call-msg--ok') || row.classList.contains('tool-call-msg--shots')) return;
  return row.dataset.readChatId;
}

function makeDisclosure() {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'chat-read-toggle';
  const count = document.createElement('span');
  const title = document.createElement('span');
  title.className = 'chat-read-title';
  button.append(createIcon(getToolIcon('chat_read'), { size: 15 }), count, title,
    createIcon('chevronRight', { size: 14, className: 'chat-read-chevron' }));
  let members: HTMLElement[] = [];
  function show(open: boolean): void {
    button.setAttribute('aria-expanded', String(open));
    for (let i = 1; i < members.length; i++) {
      members[i].classList.toggle('chat-read-folded', !open);
    }
  }
  button.addEventListener('click', () => show(button.getAttribute('aria-expanded') !== 'true'));
  return {
    button,
    show,
    sync(rows: HTMLElement[], expanded: boolean) {
      members = rows;
      const label = `${rows.length} chat reads`;
      const target = rows.at(-1)!.querySelector('.tool-call-target')?.textContent ?? '';
      if (count.textContent !== label) count.textContent = label;
      if (title.textContent !== target) title.textContent = title.title = target;
      const focus = button.ownerDocument.activeElement;
      show(expanded || (!button.contains(focus) && rows.some(row => row.contains(focus))));
    },
  };
}

const disclosures = new WeakMap<HTMLElement, ReturnType<typeof makeDisclosure>>();

/** Search and scroll restoration may target any member of a folded run. */
export function revealChatRead(row: HTMLElement): void {
  while (row.classList.contains('chat-read-folded') && row.previousElementSibling instanceof HTMLElement) {
    row = row.previousElementSibling;
  }
  disclosures.get(row)?.show(true);
}

/** Runs never cross a different child, a prose/turn boundary or another tool. */
export function syncChatReadGroups(rows: readonly HTMLElement[]): void {
  for (let start = 0; start < rows.length;) {
    const first = rows[start];
    if (!first.dataset.readChatId) { start++; continue; }
    const id = readId(first);
    let end = start + 1;
    while (id && end < rows.length && rows[end - 1].nextElementSibling === rows[end]
      && readId(rows[end]) === id) end++;

    // A prepended history page or a late result can join two existing runs.
    const repeated = end > start + 1;
    let expanded = false;
    first.classList.toggle('chat-read-folded', false);
    for (let i = start; i < end; i++) {
      const previous = disclosures.get(rows[i]);
      if (!previous) continue;
      expanded ||= previous.button.getAttribute('aria-expanded') === 'true';
      if (!repeated || i !== start) {
        previous.button.remove();
        disclosures.delete(rows[i]);
      }
    }
    if (repeated) {
      let group = disclosures.get(first);
      if (!group) {
        group = makeDisclosure();
        disclosures.set(first, group);
        first.prepend(group.button);
      }
      group.sync(rows.slice(start, end), expanded);
    }
    start = end;
  }
}

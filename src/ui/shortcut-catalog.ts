import { inputId, type KeyInput } from './input-bindings';

/**
 * The one keyboard-shortcut registry. The `?` sheet, Settings → Keyboard
 * shortcuts and the manual's reference page (checked by a test) all read it,
 * so they cannot drift apart.
 *
 * Chords use `Mod+` for Ctrl on Windows and Linux and Cmd on macOS. A chord
 * listed under `mac` replaces the default on macOS.
 */
export interface ShortcutDef {
  group: string;
  /** What the shortcut does, as the sheet shows it. */
  title: string;
  keys: string[];
  /** macOS chords, when they differ from `keys`. */
  mac?: string[];
  /** Where it works, when that is not obvious from the group. */
  where?: string;
  /** Pointer gestures and focus keys: listed, never rebound. */
  fixed?: boolean;
}

export const SHORTCUTS: readonly ShortcutDef[] = [
  { group: 'Shell', title: 'Command palette', keys: ['Mod+k', 'Mod+Shift+p'], where: 'Outside the editor' },
  { group: 'Shell', title: 'Go to file', keys: ['Mod+p'], where: 'Not inside a terminal on Windows or Linux' },
  { group: 'Shell', title: 'Keyboard shortcuts', keys: ['Shift+?'], where: 'Outside a text field' },
  { group: 'Shell', title: 'Cycle recent apps / editor tabs', keys: ['Ctrl+Tab', 'Ctrl+Shift+Tab'] },
  { group: 'Shell', title: 'Capture an issue', keys: ['Mod+i'], where: 'Outside a text field' },
  { group: 'Shell', title: 'Zoom the interface', keys: ['Ctrl+Wheel'], where: 'Desktop app', fixed: true },
  { group: 'Chat', title: 'New chat', keys: ['Mod+n'] },
  { group: 'Chat', title: 'Previous / next chat', keys: ['Ctrl+ArrowUp', 'Ctrl+ArrowDown'] },
  { group: 'Chat', title: 'Search chats, messages and issues', keys: ['Mod+f'], where: 'Code, outside the editor' },
  { group: 'Chat', title: 'Model picker', keys: ['Mod+m'] },
  { group: 'Chat', title: 'Cycle permission level (asks before a less safe level)', keys: ['Mod+Shift+m'], where: 'Composer' },
  { group: 'Chat', title: 'Send message / confirm focused action', keys: ['Enter'] },
  { group: 'Chat', title: 'Queue a follow-up during a run', keys: ['Mod+Enter'], where: 'Composer' },
  { group: 'Chat', title: 'New line in composer', keys: ['Shift+Enter'] },
  { group: 'Chat', title: 'Skill picker', keys: ['/'], where: 'Start of the composer' },
  { group: 'Chat', title: 'Dictate: hold to talk, tap to toggle', keys: ['Mod+Shift+d'] },
  { group: 'Chat', title: 'Start or stop a Fluid recording', keys: ['Mod+Alt+r'] },
  { group: 'Chat', title: 'Tool approval choices', keys: ['1', '2', '3'], where: 'Pending tool approval' },
  { group: 'Code', title: 'Chat card', keys: ['Mod+.'] },
  { group: 'Code', title: 'Toggle side panel', keys: ['Mod+j'] },
  { group: 'Code', title: 'Toggle terminal', keys: ['Ctrl+`'] },
  { group: 'Code', title: 'Split the active tab beside its panel', keys: ['Mod+\\'] },
  { group: 'Code', title: 'Open a surface from the focused launcher', keys: ['d', 't', 'f', 'b', 'a', 'p', 'i', 's'], where: 'Focused surface launcher' },
  { group: 'Editor', title: 'Save current file', keys: ['Mod+s'] },
  { group: 'Editor', title: 'Close viewer tab', keys: ['Mod+w'] },
  { group: 'Editor', title: 'Quick Edit on the selection', keys: ['Mod+k'], where: 'Editor with a selection' },
  { group: 'Editor', title: 'Find', keys: ['Mod+f'] },
  { group: 'Editor', title: 'Find and replace', keys: ['Mod+h'], mac: ['Mod+Alt+f'] },
  { group: 'Editor', title: 'Completion', keys: ['Ctrl+ ', 'Alt+`', 'Alt+i'] },
  { group: 'Editor', title: 'Accept suggestion / indent', keys: ['Tab', 'Shift+Tab'] },
  { group: 'Editor', title: 'Accept next word', keys: ['Mod+ArrowRight'] },
  { group: 'Editor', title: 'Go to definition / rename', keys: ['F12', 'F2'] },
  { group: 'Editor', title: 'Format document', keys: ['Shift+Alt+f'] },
  { group: 'Editor', title: 'Undo / redo', keys: ['Mod+z', 'Mod+Shift+z', 'Ctrl+y'] },
  { group: 'Editor', title: 'Leave the editor: Escape, then Tab', keys: ['Escape'], where: 'Editor', fixed: true },
  { group: 'Editor', title: 'Toggle Tab moving focus', keys: ['Ctrl+m'], mac: ['Shift+Alt+m'], fixed: true },
  { group: 'Navigation', title: 'Dismiss / cancel', keys: ['Escape'] },
  { group: 'Navigation', title: 'Move focus through the app', keys: ['Tab', 'Shift+Tab'], fixed: true },
  { group: 'Navigation', title: 'Move between regions: sidebar, chats, view, panels, composer', keys: ['F6', 'Shift+F6'], fixed: true },
  { group: 'Navigation', title: 'Move / select in focused view', keys: ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown', ' '] },
  { group: 'Navigation', title: 'Context menu', keys: ['ContextMenu', 'Shift+F10'] },
  { group: 'Issues', title: 'Change status, priority, assignee, labels or project', keys: ['s', 'p', 'u', 'l', 'g'] },
  { group: 'Issues', title: 'Move the focused issue', keys: ['j', 'k'] },
  { group: 'Issues', title: 'Open the focused issue', keys: ['Enter'] },
  { group: 'Issues', title: 'New issue', keys: ['c', 'Shift+c'], where: 'Outside a text field' },
  { group: 'Issues', title: 'Assign an agent, or answer it when it is waiting on you', keys: ['Shift+a'] },
  { group: 'Issues', title: 'Accept a triage issue', keys: ['y', 'Shift+y'] },
  { group: 'Issues', title: 'Decline a triage issue', keys: ['n', 'Shift+n', 'Backspace'] },
  { group: 'Issues', title: 'Move rank', keys: ['Alt+ArrowUp', 'Alt+ArrowDown'] },
  { group: 'Issues', title: 'Move board column', keys: ['Shift+ArrowLeft', 'Shift+ArrowRight'] },
  { group: 'Files', title: 'Select all / copy / cut / paste / delete', keys: ['Mod+a', 'Mod+c', 'Mod+x', 'Mod+v', 'Delete'] },
];

const isApple = () => /Mac|iPhone|iPad/.test(globalThis.navigator?.platform ?? '');

/** The chords that apply on this platform. */
export function shortcutKeys(def: ShortcutDef, apple = isApple()): string[] {
  return apple && def.mac ? def.mac : def.keys;
}

const KEY_LABELS: Record<string, string> = {
  ArrowUp: '↑', ArrowDown: '↓', ArrowLeft: '←', ArrowRight: '→', Escape: 'Esc', ' ': 'Space',
  PageUp: 'Page Up', PageDown: 'Page Down', ContextMenu: 'Menu key', Wheel: 'Scroll wheel',
};

/** `Mod+Shift+p` → `Ctrl + Shift + P` (or `Cmd + Shift + P` on macOS). */
export function formatChord(chord: string, apple = isApple()): string {
  if (chord === 'Shift+?') return '?';
  const parts = chord === ' ' ? [' '] : chord.split('+').map((part, index, all) => part === '' && index === all.length - 1 ? '+' : part).filter(Boolean);
  const key = parts.pop()!;
  const mods = parts.map((part) => part === 'Mod' ? (apple ? 'Cmd' : 'Ctrl') : part === 'Alt' && apple ? 'Option' : part);
  const label = KEY_LABELS[key] ?? (key.length === 1 && mods.length ? key.toUpperCase() : key);
  return [...mods, label].join(' + ');
}

export interface ShortcutEntry { target: KeyInput; title: string; group: string }

/** Rebindable key inputs. Physical Ctrl and Cmd alternatives stay separate so either can be changed independently. */
export function shortcutCatalog(): ShortcutEntry[] {
  const rows: ShortcutEntry[] = [];
  for (const def of SHORTCUTS) {
    if (def.fixed) continue;
    for (const chord of [...def.keys, ...(def.mac ?? [])]) {
      for (const resolved of chord.includes('Mod+') ? [chord.replace('Mod+', 'Ctrl+'), chord.replace('Mod+', 'Cmd+')] : [chord]) {
        const parts = resolved === ' ' ? [' '] : resolved.split('+');
        const key = parts.pop()!;
        rows.push({ title: def.title, group: def.group, target: { kind: 'key', key, ctrl: parts.includes('Ctrl'), meta: parts.includes('Cmd'), alt: parts.includes('Alt'), shift: parts.includes('Shift') } });
      }
    }
  }
  const seen = new Set<string>();
  return rows.filter((row) => { const id = inputId(row.target); if (seen.has(id)) return false; seen.add(id); return true; });
}

/** True for the Cmd copy of a Ctrl chord on Windows and Linux, and the Ctrl copy on macOS. */
export function isOtherPlatformTwin(entry: ShortcutEntry, catalog: readonly ShortcutEntry[], apple = isApple()): boolean {
  const { target } = entry;
  if (target.ctrl === target.meta || target.meta === apple) return false;
  const twin = inputId({ ...target, ctrl: target.meta, meta: target.ctrl });
  return catalog.some((other) => other.group === entry.group && other.title === entry.title && inputId(other.target) === twin);
}

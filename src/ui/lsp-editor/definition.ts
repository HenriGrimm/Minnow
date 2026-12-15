import { EditorSelection, Prec, type Extension } from '@codemirror/state';
import { EditorView, keymap } from '@codemirror/view';
import {
  fetchLspDefinition,
  type LspLocation,
} from '../../lsp/completion-client';
import { workspacePathsEqual } from '../../lib/normalize-workspace-path';
import { toWorkspaceFilePath } from '../../state/workspace-folders';
import { openFileInViewer } from '../file-viewer';
import { offsetToLspPosition } from './lsp-positions';

/** The tab key for a file URI: relative in the main folder, absolute anywhere else. */
function fileUriToTabPath(uri: string): string | null {
  try {
    const url = new URL(uri);
    if (url.protocol !== 'file:') return null;
    let pathname = decodeURIComponent(url.pathname);
    if (/^\/[A-Za-z]:/.test(pathname)) {
      pathname = pathname.slice(1);
    }
    return toWorkspaceFilePath(pathname);
  } catch {
    return null;
  }
}

function normalizeLocations(
  locations: LspLocation | LspLocation[] | null,
): LspLocation[] {
  if (locations == null) return [];
  return Array.isArray(locations) ? locations : [locations];
}

async function goToDefinitionAt(view: EditorView, filePath: string): Promise<boolean> {
  const head = view.state.selection.main.head;
  const lspPos = offsetToLspPosition(view, head);
  const raw = await fetchLspDefinition(filePath, lspPos.line, lspPos.character);
  const targets = normalizeLocations(raw);
  if (targets.length === 0) return false;

  const target = targets[0];
  const rel = fileUriToTabPath(target.uri);
  if (!rel) return false;

  const line = target.range?.start?.line ?? 0;
  const character = target.range?.start?.character ?? 0;

  if (workspacePathsEqual(rel, filePath)) {
    const doc = view.state.doc;
    const lineNumber = Math.min(line + 1, doc.lines);
    const lineInfo = doc.line(lineNumber);
    const col = Math.min(character, lineInfo.length);
    const anchor = lineInfo.from + col;
    view.dispatch({
      selection: EditorSelection.cursor(anchor),
      effects: EditorView.scrollIntoView(anchor, { y: 'center' }),
    });
    view.focus();
    return true;
  }

  await openFileInViewer(rel, {
    skipUnsavedGuard: false,
    initialSelection: { line, character },
  });
  return true;
}

/** Definition navigation: F12 and Mod-click. */
export function lspDefinitionExtensions(filePath: string): Extension[] {
  const definitionKeymap = keymap.of([
    {
      key: 'F12',
      run: (view) => {
        void goToDefinitionAt(view, filePath);
        return true;
      },
    },
  ]);

  const modClick = EditorView.domEventHandlers({
    mousedown(event, view) {
      if (!event.metaKey && !event.ctrlKey) return false;
      if (event.button !== 0) return false;
      const pos = view.posAtCoords({ x: event.clientX, y: event.clientY });
      if (pos == null) return false;
      view.dispatch({ selection: { anchor: pos } });
      void goToDefinitionAt(view, filePath);
      event.preventDefault();
      return true;
    },
  });

  return [Prec.high(definitionKeymap), modClick];
}

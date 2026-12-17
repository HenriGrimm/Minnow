import { closeBrackets, closeBracketsKeymap, completionKeymap } from '@codemirror/autocomplete';
import {
  defaultKeymap,
  history,
  historyKeymap,
} from '@codemirror/commands';
import { bracketMatching, codeFolding, foldGutter, foldKeymap, indentOnInput, indentUnit } from '@codemirror/language';
import { lintKeymap } from '@codemirror/lint';
import { highlightSelectionMatches, openSearchPanel, search, searchKeymap, searchPanelOpen } from '@codemirror/search';
import { createMinnowSearchPanel } from './editor-search-panel';
import { EDITOR_EXIT_HINT } from './file-editor-keymap';
import { EditorState, Prec, type Extension } from '@codemirror/state';
import {
  crosshairCursor,
  drawSelection,
  dropCursor,
  EditorView,
  highlightActiveLine,
  highlightActiveLineGutter,
  highlightSpecialChars,
  highlightTrailingWhitespace,
  highlightWhitespace,
  keymap,
  rectangularSelection,
} from '@codemirror/view';

export interface EditorCoreExtensionOptions {
  filePath: string;
  wordWrap: boolean;
  tabSize: number;
  renderWhitespace?: boolean;
}

/** Mod+H: open find and replace with the cursor in the replace field (read-only files get find only). */
export function openReplacePanel(view: EditorView): boolean {
  if (!searchPanelOpen(view.state)) openSearchPanel(view);
  const replace = view.dom.querySelector<HTMLInputElement>('.cm-search input[name="replace"]');
  if (!replace) return true;
  replace.focus();
  replace.select();
  return true;
}

/** Shared CM6 baseline: undo, brackets, folding, find/replace, multi-cursor, selection niceties. */
export function editorCoreExtensions(options: EditorCoreExtensionOptions): Extension[] {
  const tab = Math.min(8, Math.max(1, Math.round(options.tabSize)));
  const indent = ' '.repeat(tab);

  const whitespaceExts: Extension[] = options.renderWhitespace
    ? [highlightWhitespace(), highlightTrailingWhitespace()]
    : [];

  const wrapExts: Extension[] = options.wordWrap ? [EditorView.lineWrapping] : [];

  const lowPriorityKeymap = Prec.low(
    keymap.of([
      ...closeBracketsKeymap,
      ...defaultKeymap,
      ...historyKeymap,
      ...foldKeymap,
      ...searchKeymap,
      { key: 'Mod-h', mac: 'Mod-Alt-f', run: openReplacePanel, preventDefault: true },
      ...completionKeymap,
      ...lintKeymap,
    ]),
  );

  return [
    EditorView.contentAttributes.of({ 'aria-label': `Editor for ${options.filePath}`, 'aria-description': EDITOR_EXIT_HINT }),
    history(),
    closeBrackets(),
    bracketMatching(),
    foldGutter(),
    codeFolding(),
    indentUnit.of(indent),
    indentOnInput(),
    drawSelection(),
    dropCursor(),
    rectangularSelection(),
    crosshairCursor(),
    highlightActiveLine(),
    highlightActiveLineGutter(),
    highlightSpecialChars(),
    EditorState.allowMultipleSelections.of(true),
    search({ top: true, createPanel: createMinnowSearchPanel }),
    highlightSelectionMatches(),
    ...whitespaceExts,
    ...wrapExts,
    lowPriorityKeymap,
  ];
}

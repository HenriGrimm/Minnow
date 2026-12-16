/**
 * Keyboard reachability: F6 / Shift+F6 regions, the skip link, and where focus
 * lands after a view change (focusViewEntry).
 */

import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { Window } from 'happy-dom';
import { installHappyDomGlobals, teardownHappyDomAsync } from '../os/dom-helpers.mts';
import {
  installRegionCycling,
  isRegionCycleKey,
  listRegions,
  nextRegion,
} from '../../src/ui/region-cycle.ts';
import {
  focusViewEntry,
  shouldMoveFocusAfterViewChange,
} from '../../src/ui/view-focus.ts';

let win: Window;

beforeEach(() => {
  win = new Window({ url: 'http://localhost/' });
  installHappyDomGlobals(win);
  win.document.body.innerHTML = `
    <nav id="osAppRail"><button id="railCode">Code</button><button id="railAuto">Automations</button>
      <aside id="chatSidebar"><button id="chat1">Chat one</button><button id="chat2">Chat two</button></aside>
    </nav>
    <div id="appBody">
      <div id="chatArea" role="log"><p>Transcript</p></div>
      <aside id="surfaceSide"><div class="cm-editor"><div class="cm-content" contenteditable="true" id="editor"></div></div>
        <aside id="surfaceSplit"><div class="cm-editor"><div class="cm-content" contenteditable="true" id="editor2"></div></div></aside>
      </aside>
      <aside id="surfaceBottom" hidden><button id="termBtn">Terminal</button></aside>
      <div class="input-bar"><textarea id="msgInput" data-view-entry></textarea></div>
    </div>
    <main id="schedulerView" hidden>
      <h1 id="autoHeading">Automations</h1>
      <nav id="schedulerNav" data-view-entry>
        <button id="navOverview" aria-current="false">Overview</button>
        <button id="navNightly" aria-current="page">Nightly tests</button>
      </nav>
    </main>
    <main id="modelsView" hidden><h1 id="modelsHeading">Models</h1><p>No controls</p></main>
    <main id="issuesView" hidden>
      <div class="issues-list" data-view-entry='.issues-row[tabindex="0"]'>
        <button id="groupHead">Backlog</button>
        <div class="issues-row" id="row1" tabindex="-1">One</div>
        <div class="issues-row" id="row2" tabindex="0">Two</div>
      </div>
    </main>`;
});

afterEach(async () => {
  await teardownHappyDomAsync(win);
});

const $ = (id: string) => win.document.getElementById(id) as unknown as HTMLElement;
const activeId = () => (win.document.activeElement as unknown as HTMLElement | null)?.id;

function pressF6(shift = false): void {
  const target = (win.document.activeElement ?? win.document.body) as unknown as HTMLElement;
  target.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'F6', shiftKey: shift, bubbles: true, cancelable: true }) as unknown as Event);
}

test('regions are the visible ones, in cycle order', () => {
  const ids = listRegions(win.document as unknown as Document).map((el) => el.id || el.className);
  assert.deepEqual(ids, ['osAppRail', 'chatSidebar', 'chatArea', 'surfaceSide', 'surfaceSplit', 'input-bar']);
});

test('F6 and Shift+F6 step through regions and wrap', () => {
  const dispose = installRegionCycling(win.document as unknown as Document);
  $('chat1').focus();
  pressF6();
  assert.equal(activeId(), 'chatArea', 'a region with no control gets focus itself');
  pressF6();
  assert.equal(activeId(), 'editor', 'an editor region focuses the editor content');
  pressF6();
  assert.equal(activeId(), 'editor2', 'a nested editor group is its own stop');
  pressF6();
  assert.equal(activeId(), 'msgInput');
  pressF6();
  assert.equal(activeId(), 'railCode', 'wraps to the first region');
  pressF6(true);
  assert.equal(activeId(), 'msgInput', 'Shift+F6 goes back');
  pressF6(true);
  pressF6(true);
  assert.equal(activeId(), 'editor', 'the outer panel keeps its own editor, not the nested one');
  dispose();
});

test('a region remembers the control that last had focus in it', () => {
  const dispose = installRegionCycling(win.document as unknown as Document);
  $('chat2').focus();
  pressF6();
  pressF6(true);
  assert.equal(activeId(), 'chat2');
  dispose();
});

test('only plain F6 or Shift+F6 cycles', () => {
  assert.equal(isRegionCycleKey({ key: 'F6', ctrlKey: false, metaKey: false, altKey: false }), true);
  assert.equal(isRegionCycleKey({ key: 'F6', ctrlKey: true, metaKey: false, altKey: false }), false);
  assert.equal(isRegionCycleKey({ key: 'F5', ctrlKey: false, metaKey: false, altKey: false }), false);
  assert.equal(nextRegion([], null, 1), null);
});

test('the skip link is first in the page and jumps to the open view', () => {
  const dispose = installRegionCycling(win.document as unknown as Document);
  const link = win.document.body.firstElementChild as unknown as HTMLAnchorElement;
  assert.equal(link.className, 'mn-skip-link');
  assert.equal(link.textContent, 'Skip to main content');
  link.click();
  assert.equal(activeId(), 'msgInput', 'in Code it lands in the composer');
  $('appBody').hidden = true;
  $('schedulerView').hidden = false;
  link.click();
  assert.equal(activeId(), 'navNightly', 'in a hub it lands on the current item');
  dispose();
  assert.equal(win.document.querySelector('.mn-skip-link'), null);
});

test('focusViewEntry: composer in Code, current item in a hub, heading otherwise', () => {
  assert.equal(focusViewEntry($('appBody')), true);
  assert.equal(activeId(), 'msgInput');

  $('appBody').hidden = true;
  $('schedulerView').hidden = false;
  focusViewEntry($('schedulerView'));
  assert.equal(activeId(), 'navNightly');

  $('schedulerView').hidden = true;
  $('issuesView').hidden = false;
  focusViewEntry($('issuesView'));
  assert.equal(activeId(), 'row2', 'the entry selector picks the focused issue row');

  $('issuesView').hidden = true;
  $('modelsView').hidden = false;
  focusViewEntry($('modelsView'));
  assert.equal(activeId(), 'modelsHeading');
  assert.equal($('modelsHeading').getAttribute('tabindex'), '-1', 'the heading is focusable but not in the Tab order');

  assert.equal(focusViewEntry($('schedulerView')), false, 'a hidden view takes no focus');
});

test('focus moves after a view change only when it was lost or left on the rail', () => {
  const view = $('schedulerView');
  view.hidden = false;
  (win.document.activeElement as unknown as HTMLElement | null)?.blur?.();
  assert.equal(shouldMoveFocusAfterViewChange(view, win.document as unknown as Document), true, 'focus on the body');
  $('railAuto').focus();
  assert.equal(shouldMoveFocusAfterViewChange(view, win.document as unknown as Document), true, 'focus on the rail button');
  $('navOverview').focus();
  assert.equal(shouldMoveFocusAfterViewChange(view, win.document as unknown as Document), false, 'focus already in the view');
  $('msgInput').focus();
  assert.equal(shouldMoveFocusAfterViewChange(view, win.document as unknown as Document), false, 'focus the user put elsewhere stays');
  $('appBody').hidden = true;
  assert.equal(shouldMoveFocusAfterViewChange(view, win.document as unknown as Document), true, 'focus on a control that is now hidden');
});

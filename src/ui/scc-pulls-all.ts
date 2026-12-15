/**
 * Pull requests of every repository in one list, newest first.
 *
 * Each repository keeps its own view (scc-pulls.ts) for the detail, its actions
 * and the create form. This page only merges their rows and swaps the detail.
 */

import '../styles/scc-all-repos.css';
import { forgeRefresh, forgeStatus, type ForgeStatus, type PullRequestSummary } from '../state/forge-api';
import { openContextMenu } from './context-menu';
import { createPullsView, matchesPullSearch, PR_FILTERS, type PrFilter, type RepoPullsView } from './scc-pulls';
import { eachLimited } from './scc-repo-status';
import {
  button,
  drillIn,
  el,
  emptyState,
  errorStrip,
  forgeUnavailableCopy,
  listNavigator,
  pageBar,
  searchBox,
  segmented,
  skeletonRows,
  unavailableState,
  type SccAllContext,
  type SccRepoTarget,
  type SccView,
} from './scc-shared';

interface Source {
  id: string;
  target: SccRepoTarget;
  forge: ForgeStatus | null;
  /** Its list arrived at least once, or is known to be unavailable. */
  loaded: boolean;
  view: RepoPullsView;
}

const READS_AT_ONCE = 3;

export function createAllPullsView(ctx: SccAllContext): SccView {
  const root = el('div', 'scc-page scc-pulls scc-pulls--all');
  const bar = pageBar('Pull requests');
  const split = el('div', 'scc-split');
  const drill = drillIn(split);
  const listCol = el('div', 'scc-split__list');
  const listBody = el('div', 'scc-split__list-body');
  const notes = el('div', 'scc-pulls__notes');
  listCol.append(notes, listBody);
  const emptyDetail = el('div', 'scc-split__detail');
  emptyDetail.append(emptyState({
    icon: 'gitMerge', title: 'Select a pull request', body: 'Its description, checks, commits, and files show here.',
  }));
  split.append(listCol, emptyDetail);
  root.append(bar.root, split);
  listBody.append(skeletonRows(6));

  const sources = new Map<string, Source>();
  let filter: PrFilter = 'open';
  let shownId: string | null = null;
  let destroyed = false;
  let request = 0;

  const searchField = searchBox('Search pull requests');
  const search = searchField.input;
  search.addEventListener('input', () => render());
  const filters = segmented<PrFilter>({
    label: 'Pull request state', items: PR_FILTERS, value: filter,
    onChange: (next) => {
      filter = next;
      listBody.replaceChildren(skeletonRows(5));
      void refresh();
    },
  });
  bar.controls.append(filters.root, searchField.root);
  const createBtn = button({
    label: 'New pull request', title: 'New pull request', icon: 'plus', variant: 'primary', onClick: () => openCreateMenu(createBtn),
  });
  createBtn.setAttribute('aria-haspopup', 'menu');
  bar.actions.append(createBtn);

  const ordered = (): Source[] => ctx.repos().flatMap((target) => sources.get(target.id) ?? []);
  const available = (): Source[] => ordered().filter((source) => source.forge?.supported);

  function createSource(target: SccRepoTarget): Source {
    const { id } = target;
    const source: Source = { id, target, forge: null, loaded: false, view: undefined! };
    // Reads the current target each time: a branch switch must not leave the view on the old one.
    const own = (): SccRepoTarget['ctx'] => source.target.ctx;
    source.view = createPullsView({
      ...target.ctx,
      getBranch: () => own().getBranch(),
      setBadge: () => undefined,
    }, {
      getForgeStatus: () => source.forge,
      group: {
        id,
        label: () => source.target.label,
        drill,
        filter: () => filter,
        showOpen: () => {
          filter = 'open';
          search.value = '';
          filters.setValue('open');
          void refresh();
        },
        isShown: () => shownId === id,
        show: () => show(source),
        changed: () => render(),
      },
    });
    return source;
  }

  function show(source: Source | null): void {
    shownId = source?.id ?? null;
    const detail = source?.view.detail ?? emptyDetail;
    if (split.children[1] !== detail) split.replaceChildren(listCol, detail);
  }

  function syncSources(): void {
    const targets = ctx.repos();
    for (const [id, source] of sources) {
      if (targets.some((target) => target.id === id && target.absPath === source.target.absPath)) continue;
      source.view.destroy();
      sources.delete(id);
      if (shownId === id) show(null);
    }
    for (const target of targets) {
      const source = sources.get(target.id) ?? createSource(target);
      source.target = target;
      sources.set(target.id, source);
    }
  }

  async function refresh(): Promise<void> {
    if (destroyed) return;
    const current = ++request;
    syncSources();
    await eachLimited(ordered(), async (source) => {
      source.forge = await forgeStatus(source.target.absPath);
      if (destroyed || current !== request || sources.get(source.id) !== source) return;
      await source.view.refresh();
      if (destroyed || current !== request) return;
      source.loaded = true;
      render();
    }, READS_AT_ONCE);
    if (destroyed || current !== request) return;
    settleDetail();
  }

  /** With nothing on screen, show the newest pull request, as one repository does. */
  function settleDetail(): void {
    const shown = shownId ? sources.get(shownId) : undefined;
    if (shown && (shown.view.isCreating() || shown.view.selected())) return;
    const first = listed()[0];
    if (first) void first.source.view.select(first.pr.number);
    else show(null);
  }

  function listed(): { source: Source; pr: PullRequestSummary }[] {
    return available().flatMap((source) => source.view.pulls().map((pr) => ({ source, pr })))
      .sort((a, b) => Date.parse(b.pr.updatedAt) - Date.parse(a.pr.updatedAt));
  }

  function render(): void {
    if (destroyed) return;
    const usable = available();
    const loading = ordered().some((source) => !source.loaded);
    const none = !usable.length && !loading;
    bar.controls.hidden = none;
    bar.actions.hidden = none;
    split.classList.toggle('scc-split--single', none);
    if (none) {
      renderUnavailable();
      return;
    }

    renderNotes();
    const all = listed();
    const query = search.value.trim().toLowerCase();
    const visible = all.filter(({ pr }) => matchesPullSearch(pr, query));
    bar.count.textContent = query ? `${visible.length} of ${all.length}` : String(all.length);
    createBtn.disabled = !usable.length;
    if (filter === 'open' || filter === 'all') {
      const open = all.filter(({ pr }) => pr.state === 'open').length;
      ctx.setBadge('pulls', open ? { kind: 'count', value: open } : null);
    }
    if (!visible.length) {
      if (loading) listBody.replaceChildren(skeletonRows(6));
      else if (query) {
        listBody.replaceChildren(emptyState({
          title: 'No matching pull requests', body: 'Try a title, number, branch, author, or label.',
          action: button({ label: 'Clear search', variant: 'ghost', onClick: () => { search.value = ''; render(); search.focus(); } }),
        }));
      } else if (usable.some((source) => source.view.error())) listBody.replaceChildren();
      else {
        listBody.replaceChildren(emptyState({
          icon: 'gitMerge', title: filter === 'open' ? 'No open pull requests' : 'No pull requests',
          body: 'Push a branch and open one to get review and CI on it.',
        }));
      }
      return;
    }

    const focused = listBody.contains(document.activeElement) ? (document.activeElement as HTMLElement).dataset : undefined;
    const { repo, number } = focused ?? {};
    const rows = visible.map(({ source, pr }) => source.view.buildRow(pr));
    listBody.replaceChildren(...rows);
    if (number) rows.find((row) => row.dataset.repo === repo && row.dataset.number === number)?.focus({ preventScroll: true });
  }

  /** One repository that fails or has no GitHub remote must not hide the others. */
  function renderNotes(): void {
    const rows: HTMLElement[] = [];
    for (const source of available()) {
      const error = source.view.error();
      if (error) rows.push(errorStrip(`${source.target.label}: ${error}`, () => void source.view.refresh()));
    }
    const without = ordered().filter((source) => source.loaded && !source.forge?.supported);
    if (without.length) {
      const note = el('p', 'scc-pulls__note', `No pull requests from ${without.map((source) => source.target.label).join(', ')}`);
      note.title = without.map((source) => `${source.target.label}: ${source.forge?.reason || 'Not on GitHub'}`).join('\n');
      rows.push(note);
    }
    notes.replaceChildren(...rows);
  }

  function renderUnavailable(): void {
    notes.replaceChildren();
    bar.count.textContent = '';
    ctx.setBadge('pulls', null);
    show(null);
    // Lead with the one the user can fix, such as signing in to GitHub.
    const copies = ordered().flatMap((source) => (source.forge ? forgeUnavailableCopy(source.forge, 'Pull requests') : []));
    const copy = copies.find((entry) => entry.hint) ?? copies[0] ?? { title: 'Pull requests unavailable', body: 'No repository here is on GitHub.' };
    listBody.replaceChildren(unavailableState({
      ...copy,
      action: copy.hint ? button({ label: 'Check again', variant: 'primary', onClick: () => void recheck() }) : undefined,
    }));
  }

  async function recheck(): Promise<void> {
    await eachLimited(ordered(), (source) => forgeRefresh(source.target.absPath), READS_AT_ONCE);
    await refresh();
  }

  function openCreateMenu(anchor: HTMLElement): void {
    const choices = available();
    if (choices.length === 1) {
      void choices[0]!.view.openCreateForm();
      return;
    }
    openContextMenu({
      anchor, restoreFocus: anchor, label: 'New pull request in', items: [
        { kind: 'heading', label: 'New pull request in' },
        ...choices.map((source) => ({
          id: `new-pr:${source.id}`, label: source.target.label, hint: source.target.ctx.getBranch() || undefined,
          onSelect: () => void source.view.openCreateForm(),
        })),
      ],
    });
  }

  const navigate = listNavigator({ getRows: () => [...listBody.querySelectorAll<HTMLElement>('.scc-prrow')] });

  void refresh();

  return {
    root,
    refresh,
    onKey: (event) => {
      const { target } = event;
      if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement || target instanceof HTMLSelectElement
        || (target instanceof HTMLElement && split.children[1]?.contains(target))) return false;
      return navigate(event);
    },
    destroy: () => {
      destroyed = true;
      for (const source of sources.values()) source.view.destroy();
      sources.clear();
      root.remove();
    },
  };
}

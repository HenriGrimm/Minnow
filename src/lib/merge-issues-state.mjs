import { maxIssueNumberForProjectKey, reconcileDuplicateIssueIds } from './issue-id-uniqueness.mjs';

function equal(a, b) {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length
      && a.every((value, i) => equal(value, b[i]));
  }
  // These are JSON records, but renderer/server normalization can insert their
  // keys in different orders. Missing optional fields also equal undefined.
  const keys = Object.keys(a).filter((key) => a[key] !== undefined);
  return keys.length === Object.keys(b).filter((key) => b[key] !== undefined).length
    && keys.every((key) => Object.hasOwn(b, key) && equal(a[key], b[key]));
}

function issueContentKey(issue) {
  return JSON.stringify({ ...issue, id: undefined }, (_key, value) => {
    if (!record(value)) return value;
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, value[key]]));
  });
}

function record(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** Ids a card points at, so a rekey of one of them still reaches the pointer. */
function referencedIssueIds(issue) {
  const ids = [];
  if (typeof issue.parentId === 'string') ids.push(issue.parentId);
  for (const ref of Array.isArray(issue.issueRefs) ? issue.issueRefs : []) {
    if (ref && typeof ref.issueId === 'string') ids.push(ref.issueId);
  }
  return ids;
}

/**
 * Drop every card the caller did not touch from both sides of a save.
 *
 * `mergeIssuesState` returns the remote card for an id that is absent from
 * both `base` and `local`, which is exactly what it returns for an id whose
 * card is equal on both sides. So sending only the cards that differ (plus the
 * cards those point at, which a rekey may rewrite) merges to the same result,
 * and a one-field edit on a large board sends kilobytes instead of twice the
 * board. Every non-issue field is kept whole.
 *
 * Returns null when either side has duplicate ids; that repair needs the whole
 * list, so the caller sends everything.
 */
export function trimIssuesSaveToChanges(base, local) {
  const baseById = new Map();
  for (const issue of base.issues) {
    if (baseById.has(issue.id)) return null;
    baseById.set(issue.id, issue);
  }
  const localById = new Map();
  for (const issue of local.issues) {
    if (localById.has(issue.id)) return null;
    localById.set(issue.id, issue);
  }
  const touched = new Set();
  for (const [id, issue] of localById) {
    if (!equal(issue, baseById.get(id))) touched.add(id);
  }
  for (const id of baseById.keys()) {
    if (!localById.has(id)) touched.add(id);
  }
  for (const id of [...touched]) {
    for (const issue of [baseById.get(id), localById.get(id)]) {
      if (issue) for (const ref of referencedIssueIds(issue)) touched.add(ref);
    }
  }
  return {
    base: { ...base, issues: base.issues.filter((issue) => touched.has(issue.id)) },
    local: { ...local, issues: local.issues.filter((issue) => touched.has(issue.id)) },
  };
}

/** Merge only the caller's edits onto the newest persisted state. */
export function mergeIssuesState(base, local, remote) {
  // Older files may already contain duplicate IDs; repair them before the
  // ID-indexed merge so no card disappears when a Map is built below.
  base = { ...base, issues: reconcileDuplicateIssueIds(base.issues) };
  local = { ...local, issues: reconcileDuplicateIssueIds(local.issues) };
  remote = { ...remote, issues: reconcileDuplicateIssueIds(remote.issues) };

  // A previous server save may have rekeyed our new card while a renderer edit
  // was pending. Move the old baseline and pending edits to that returned ID
  // before comparing fields, so the edit cannot land on the other window's card.
  const remoteByOriginalId = new Map(remote.issues.map((issue) => [issue.id, issue]));
  const returnedIds = new Map();
  let remoteByContent;
  for (const before of base.issues) {
    const atOldId = remoteByOriginalId.get(before.id);
    if (!atOldId || equal(atOldId, before)) continue;
    // Index once instead of serializing every remote card for every changed
    // baseline card. This merge runs during background refreshes in the UI too.
    if (!remoteByContent) {
      remoteByContent = new Map();
      for (const candidate of remote.issues) {
        const key = issueContentKey(candidate);
        if (!remoteByContent.has(key)) remoteByContent.set(key, candidate);
      }
    }
    const returned = remoteByContent.get(issueContentKey(before));
    if (returned) returnedIds.set(before.id, returned.id);
  }
  if (returnedIds.size) {
    const rewrite = (rows) => rows.map((issue) => ({
      ...issue,
      id: returnedIds.get(issue.id) ?? issue.id,
      ...(issue.parentId && returnedIds.has(issue.parentId)
        ? { parentId: returnedIds.get(issue.parentId) } : {}),
      ...(issue.issueRefs ? { issueRefs: issue.issueRefs.map((ref) => ({
        ...ref, issueId: returnedIds.get(ref.issueId) ?? ref.issueId,
      })) } : {}),
    }));
    base = { ...base, issues: rewrite(base.issues) };
    local = { ...local, issues: rewrite(local.issues) };
  }

  // Two windows can allocate the same next KEY-n before either save completes.
  // The server serializes writes; rekey the second new card against its newest
  // state and update references authored in the same local snapshot.
  const baseIds = new Set(base.issues.map((issue) => issue.id));
  const remoteById = new Map(remote.issues.map((issue) => [issue.id, issue]));
  const used = new Set([...remoteById.keys(), ...local.issues.map((issue) => issue.id)]);
  const remapped = new Map();
  const localIssues = local.issues.map((issue) => {
    const remoteIssue = remoteById.get(issue.id);
    if (baseIds.has(issue.id) || !remoteIssue || equal(issue, remoteIssue)) return issue;
    const match = /^([A-Z0-9]+)-\d+$/i.exec(issue.id);
    const prefix = match?.[1].toUpperCase() ?? 'ISS';
    let next = maxIssueNumberForProjectKey([...remote.issues, ...local.issues], prefix) + 1;
    while (used.has(`${prefix}-${next}`)) next += 1;
    const id = `${prefix}-${next}`;
    used.add(id);
    remapped.set(issue.id, id);
    return { ...issue, id };
  }).map((issue) => ({
    ...issue,
    ...(issue.parentId && remapped.has(issue.parentId) ? { parentId: remapped.get(issue.parentId) } : {}),
    ...(issue.issueRefs ? { issueRefs: issue.issueRefs.map((ref) => ({
      ...ref, issueId: remapped.get(ref.issueId) ?? ref.issueId,
    })) } : {}),
  }));
  if (remapped.size) local = { ...local, issues: localIssues };

  function merge(before, mine, theirs, preferLocal = true) {
    if (equal(mine, before)) return theirs;
    if (equal(theirs, before) || equal(mine, theirs)) return mine;
    if (mine === undefined || theirs === undefined) return undefined;
    if (Array.isArray(mine) && Array.isArray(theirs) && Array.isArray(before)
      && [...before, ...mine, ...theirs].every((value) => typeof value === 'string')) {
      const old = new Set(before), left = new Set(mine), right = new Set(theirs);
      return [...new Set([...theirs, ...mine])].filter((value) => !old.has(value) || (left.has(value) && right.has(value)));
    }
    if (Array.isArray(mine) && Array.isArray(theirs) && Array.isArray(before)
      && [...before, ...mine, ...theirs].every((row) => record(row) && typeof row.id === 'string')) {
      const index = (rows) => new Map(rows.map((row) => [row.id, row]));
      const b = index(before), l = index(mine), r = index(theirs);
      const out = [];
      for (const id of new Set([...r.keys(), ...l.keys()])) {
        const old = b.get(id), left = l.get(id), right = r.get(id);
        // Explicit deletion wins over a stale renderer's edits; new rows survive.
        if (old !== undefined && (left === undefined || right === undefined)) continue;
        if (old === undefined && left !== undefined && right !== undefined && !equal(left, right)) {
          throw new Error(`Issue ID ${id} was created in another window. Your unsaved issue is retained; copy it before reloading.`);
        }
        const value = old === undefined ? left ?? right : merge(old, left, right, preferLocal);
        if (value !== undefined) out.push(value);
      }
      return out;
    }
    if (record(mine) && record(theirs) && record(before)) {
      const winner = typeof mine.updatedAt === 'number' && typeof theirs.updatedAt === 'number'
        ? mine.updatedAt > theirs.updatedAt : preferLocal;
      const out = {};
      for (const key of new Set([...Object.keys(theirs), ...Object.keys(mine)])) {
        const value = ['nextId', 'updatedAt', 'localChangedAt'].includes(key)
          && typeof mine[key] === 'number' && typeof theirs[key] === 'number'
          ? Math.max(mine[key], theirs[key])
          : merge(before[key], mine[key], theirs[key], winner);
        if (value !== undefined) out[key] = value;
      }
      return out;
    }
    return preferLocal ? mine : theirs;
  }
  return merge(base, local, remote);
}

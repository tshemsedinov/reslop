'use strict';

const path = require('node:path');

const taskConfig = require('./tasks.json');
const { label: REPO_TASKS_LABEL, kinds: TASK_KINDS } = taskConfig;
const { fields: TASK_FIELDS } = taskConfig;
const { cmpEn } = require('./utilities.js');

const REVIEW_DIR = '.plan';
const LOG_DIR = '.log';
const ISSUE_FILE = 'issue';
const ORIGIN_ORDER = ['staged', 'unstaged', 'untracked', 'commit', 'pr'];
const TASKS_FILE = 'TODOs';

const TASK_KIND_IDS = TASK_KINDS.map((kind) => kind.id);
const TASK_KIND_ALIAS = { backlog: 'debt', issues: 'debt' };

const TOTAL_LABEL = 'total';
const MANIFEST = 'package.json';
const LOCKFILE = 'package-lock.json';
const DEP_KIND = { [MANIFEST]: 'manifest', [LOCKFILE]: 'lockfile' };

// A task in a block that is not a kind has the kind ''
const taskKind = (todo) => {
  const kind = todo && todo.kind;
  if (kind === '' || TASK_KIND_IDS.includes(kind)) return kind;
  return TASK_KIND_ALIAS[kind] ?? 'debt';
};

const kindFields = (id) => {
  const kind = TASK_KINDS.find((entry) => entry.id === id);
  return kind ? kind.fields : [];
};

const taskTitle = (id) => {
  for (const kind of TASK_KINDS) {
    if (kind.id === id) return kind.title;
  }
  return TASK_KINDS[0].title;
};

const posixRel = (rel) => `${rel ?? ''}`.replaceAll('\\', '/');

const hasSegment = (rel, name) => posixRel(rel).split('/').includes(name);

const isPathInScope = (rel, paths) => {
  if (!paths.length) return true;
  for (const spec of paths) {
    const norm = posixRel(spec).replace(/\/+$/, '');
    if (!norm || norm === '.') return true;
    if (rel === norm || rel.startsWith(`${norm}/`)) return true;
  }
  return false;
};

const itemPath = (item) => item?.file?.newPath || item?.file?.oldPath || '';

const depFileMeta = (rel) => {
  const normalized = posixRel(rel);
  const kind = DEP_KIND[path.posix.basename(normalized)];
  if (!normalized || !kind) return null;
  return { kind, dir: path.posix.dirname(normalized) };
};

const relOf = (dir, name) => (dir === '.' ? name : `${dir}/${name}`);

const listFilePath = (rel) => {
  const meta = depFileMeta(rel);
  if (meta && meta.kind === 'lockfile') return relOf(meta.dir, MANIFEST);
  return posixRel(rel);
};

const groupByPath = (items) => {
  const byPath = new Map();
  for (const item of items) {
    const rel = itemPath(item);
    const list = byPath.get(rel);
    if (list) list.push(item);
    else byPath.set(rel, [item]);
  }
  return byPath;
};

const listPath = (item) => listFilePath(itemPath(item));

const isTaskItem = (item) => item?.origin === 'task';

const isReadOnlyOrigin = (origin) => origin === 'commit' || origin === 'pr';

const isTasksEntry = (entry) => entry?.kind === 'tasks';

const isTotalEntry = (entry) => entry?.kind === 'total';

const stubFileItem = (rel, origin) => ({
  origin,
  file: {
    oldPath: rel,
    newPath: rel,
    isNew: false,
    isDeleted: false,
    isBinary: false,
    preamble: [],
    hunks: [],
  },
  hunk: null,
  blockId: 0,
  patchAdd: '',
  patchRevert: '',
});

const makeTaskItem = () => ({
  ...stubFileItem(TASKS_FILE, 'task'),
  blockId: 'task',
});

const fileStatus = (origins) => {
  const seen = ORIGIN_ORDER.filter((origin) => origins.includes(origin));
  const key = seen.join('+');
  return key === 'staged+unstaged' ? 'partial' : key;
};

// A loaded hunk never changes, so the lines of its blocks are counted once
const blockDeltas = new WeakMap();

const countBlocks = (hunk) => {
  const deltas = new Map();
  for (const line of hunk.lines) {
    const { type, blockId } = line;
    if (type !== 'add' && type !== 'del') continue;
    let delta = deltas.get(blockId);
    if (!delta) {
      delta = { added: 0, removed: 0 };
      deltas.set(blockId, delta);
    }
    if (type === 'add') delta.added += 1;
    else delta.removed += 1;
  }
  return deltas;
};

const lineDelta = ({ hunk, blockId }) => {
  const total = { added: 0, removed: 0 };
  if (!hunk || !hunk.lines) return total;
  let deltas = blockDeltas.get(hunk);
  if (!deltas) {
    deltas = countBlocks(hunk);
    blockDeltas.set(hunk, deltas);
  }
  if (typeof blockId === 'number') return deltas.get(blockId) ?? total;
  for (const delta of deltas.values()) {
    total.added += delta.added;
    total.removed += delta.removed;
  }
  return total;
};

const emptyCounts = () => ({
  remaining: 0,
  added: 0,
  removed: 0,
  stagedAdded: 0,
  stagedRemoved: 0,
  unstagedAdded: 0,
  unstagedRemoved: 0,
  staged: 0,
  unstaged: 0,
});

const addLineDelta = (group, origin, delta) => {
  group.added += delta.added;
  group.removed += delta.removed;
  if (origin === 'staged') {
    group.stagedAdded += delta.added;
    group.stagedRemoved += delta.removed;
    return;
  }
  group.unstagedAdded += delta.added;
  group.unstagedRemoved += delta.removed;
};

const originLineDelta = (entry) => {
  if (entry.stagedAdded !== undefined || entry.unstagedAdded !== undefined) {
    return {
      stagedAdded: entry.stagedAdded ?? 0,
      stagedRemoved: entry.stagedRemoved ?? 0,
      unstagedAdded: entry.unstagedAdded ?? 0,
      unstagedRemoved: entry.unstagedRemoved ?? 0,
    };
  }
  const added = entry.added ?? 0;
  const removed = entry.removed ?? 0;
  const staged = entry.status === 'staged';
  return {
    stagedAdded: staged ? added : 0,
    stagedRemoved: staged ? removed : 0,
    unstagedAdded: staged ? 0 : added,
    unstagedRemoved: staged ? 0 : removed,
  };
};

const fileEntries = (items) => {
  const groups = new Map();
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (isTaskItem(item)) continue;
    const path = listPath(item);
    if (!path) continue;
    if (!groups.has(path)) {
      const fields = { origins: [], firstIndex: i, openIndex: i };
      groups.set(path, { path, ...fields, ...emptyCounts(), date: '' });
    }
    const group = groups.get(path);
    const { origin } = item;
    if (item.date && !group.date) group.date = item.date;
    group.origins.push(origin);
    group.remaining += 1;
    addLineDelta(group, origin, lineDelta(item));
    if (origin === 'staged') group.staged += 1;
    if (origin === 'unstaged') {
      if (group.unstaged === 0) group.openIndex = i;
      group.unstaged += 1;
    }
  }
  const entries = [...groups.values()];
  for (const group of entries) group.status = fileStatus(group.origins);
  entries.sort((left, right) => cmpEn(left.path, right.path));
  return entries;
};

const fileTotals = (files) => {
  const label = { path: TOTAL_LABEL, kind: 'total', status: '' };
  const total = { ...label, ...emptyCounts() };
  for (const entry of files) {
    if (isTasksEntry(entry) || isTotalEntry(entry)) continue;
    const remaining = entry.remaining ?? 0;
    const staged = entry.staged ?? 0;
    const lines = originLineDelta(entry);
    const listed = entry.unstaged ?? Math.max(0, remaining - staged);
    const untracked = entry.status === 'untracked';
    total.remaining += remaining;
    total.added += entry.added ?? 0;
    total.removed += entry.removed ?? 0;
    total.stagedAdded += lines.stagedAdded;
    total.stagedRemoved += lines.stagedRemoved;
    total.unstagedAdded += lines.unstagedAdded;
    total.unstagedRemoved += lines.unstagedRemoved;
    total.staged += staged;
    total.unstaged += untracked && listed === 0 ? remaining : listed;
  }
  return total;
};

const isMultiselect = (view) =>
  view.multiselect ?? view.listSelection?.length > 1;

const viewedCommit = (entry, rev, revShort) => {
  if (entry.pending) return !rev && !revShort;
  const ids = [rev, revShort].filter(Boolean);
  return ids.some((id) => entry.sha === id || entry.shortSha === id);
};

const selectableRow = (pane, entry, view) => {
  if (!entry) return false;
  if (pane === 'branches') return !entry.current;
  if (pane === 'commits') {
    return !entry.pending && !viewedCommit(entry, view.rev, view.revShort);
  }
  if (pane === 'files') return !isTasksEntry(entry);
  if (pane === 'diff') {
    return !isTaskItem(entry) && !isReadOnlyOrigin(entry.origin);
  }
  if (pane === 'npm') return entry.kind !== 'bin' && !entry.empty;
  return true;
};

module.exports = {
  REPO_TASKS_LABEL,
  TASK_KINDS,
  TASK_FIELDS,
  REVIEW_DIR,
  LOG_DIR,
  ISSUE_FILE,
  TASKS_FILE,
  TOTAL_LABEL,
  MANIFEST,
  LOCKFILE,
  taskKind,
  kindFields,
  taskTitle,
  posixRel,
  hasSegment,
  isPathInScope,
  itemPath,
  depFileMeta,
  relOf,
  listFilePath,
  groupByPath,
  listPath,
  isTaskItem,
  isReadOnlyOrigin,
  isTasksEntry,
  isTotalEntry,
  stubFileItem,
  makeTaskItem,
  fileStatus,
  lineDelta,
  emptyCounts,
  fileEntries,
  fileTotals,
  isMultiselect,
  viewedCommit,
  selectableRow,
};

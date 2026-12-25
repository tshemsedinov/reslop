'use strict';

const fs = require('node:fs');
const path = require('node:path');

const runs = require('../runs/runs.js');
const { isRunsRel } = runs;
const { REVIEW_DIR, posixRel, hasSegment } = require('../common/files.js');
const { resolveGitDirs } = require('../git/local.js');
const { relInside, listEntries } = require('../common/utilities.js');

const DEBOUNCE_MS = 200;
const UNKNOWN_PATH = '.';
const MODULES_STAMP = 'node_modules/.package-lock.json';
const NPM_FILES = ['package.json', 'package-lock.json', MODULES_STAMP];

const SKIP_DIRS = ['node_modules', REVIEW_DIR, 'coverage', 'dist', '.cache'];

const GIT_WATCH_NAMES = [
  'HEAD',
  'index',
  'packed-refs',
  'FETCH_HEAD',
  'ORIG_HEAD',
  'refs',
  'rebase-merge',
  'rebase-apply',
];

const IGNORED_SUFFIXES = ['~', '.swp', '.swo'];

const REVIEW_HOLD_MS = 200;

// Node emulates it on Linux: it watches node_modules too, and it loses a file
// of the root once a save replaces it through a rename
const canWatchRecursive = (platform = process.platform) =>
  platform === 'win32' || platform === 'darwin';

const ignoredName = (name) => {
  const suffix = IGNORED_SUFFIXES.some((item) => name.endsWith(item));
  const backup = name.startsWith('.#');
  const store = name === '.DS_Store';
  return suffix || backup || store;
};

// Linked worktrees keep their HEAD and index in `.git/worktrees/<name>`
const ignoredLinkedRel = (parts) => {
  const leaf = parts[3] ?? '';
  if (leaf === '' || leaf === 'logs') return false;
  return !GIT_WATCH_NAMES.includes(leaf);
};

const ignoredGitRel = (parts) => {
  const name = parts[1] ?? '';
  const sub = parts[2];
  if (name === 'worktrees') return ignoredLinkedRel(parts);
  if (name === 'logs' && sub === 'HEAD') return false;
  return name !== '' && !GIT_WATCH_NAMES.includes(name);
};

const ignoredRel = (rel) => {
  const norm = posixRel(rel);
  if (!norm || norm === '.') return false;
  if (norm === MODULES_STAMP) return false;
  const parts = norm.split('/');
  if (parts.some((part) => SKIP_DIRS.includes(part))) return true;
  const gitAt = parts.indexOf('.git');
  if (gitAt >= 0) return ignoredGitRel(parts.slice(gitAt));
  return ignoredName(parts[parts.length - 1]);
};

// Watched for their own entries only, never as a tree
const FLAT_DIRS = [REVIEW_DIR, 'node_modules'];

const skipDirName = (name) => name === '.git' || SKIP_DIRS.includes(name);

const reviewMarkdown = (rel) => {
  const parts = posixRel(rel).split('/');
  return parts.at(-2) === REVIEW_DIR && rel.endsWith('.md');
};

const isReviewDir = (root, dir) =>
  hasSegment(path.relative(root, dir), REVIEW_DIR);

const hasFile = (full) => {
  try {
    fs.accessSync(full);
    return true;
  } catch {
    return false;
  }
};

const isBareReviewName = (root, dir, rel) => {
  if (!rel || rel.includes('/')) return false;
  const base = path.basename(rel);
  if (hasFile(path.join(dir, base))) return false;
  return hasFile(path.join(root, REVIEW_DIR, base));
};

const isReviewEvent = (root, dir, name) => {
  if (isReviewDir(root, dir)) return true;
  if (!name) return false;
  const rel = posixRel(path.relative(root, path.join(dir, name)));
  if (reviewMarkdown(rel)) return true;
  return isBareReviewName(root, dir, rel);
};

const isOwnDirEvent = (dir, name) => {
  if (!name) return false;
  const base = path.basename(dir);
  const slash = posixRel(name);
  const bare = slash.startsWith('./') ? slash.slice(2) : slash;
  const trimmed = bare.endsWith('/') ? bare.slice(0, -1) : bare;
  if (trimmed === base) {
    try {
      return !fs.statSync(path.join(dir, trimmed)).isFile();
    } catch {
      return true;
    }
  }
  const full = path.resolve(dir, name);
  if (full === path.resolve(dir)) return true;
  if (path.basename(full) !== base) return false;
  try {
    return fs.realpathSync(full) === fs.realpathSync(dir);
  } catch {
    return false;
  }
};

const unchangedSince = (full, since) => {
  try {
    const stat = fs.statSync(full);
    return Math.max(stat.mtimeMs, stat.ctimeMs) < since;
  } catch {
    return false;
  }
};

const closeWatcher = (watcher) => {
  try {
    watcher.close();
  } catch {
    // already closed
  }
};

class DiskWatcher {
  constructor(options) {
    this.root = path.resolve(options.root);
    this.debounceMs = options.debounceMs ?? DEBOUNCE_MS;
    this.onChange = options.onChange;
    this.onReview = options.onReview;
    this.onPaths = options.onPaths;
    this.matchReview = options.matchReview ?? null;
    this.recursive = options.recursive ?? canWatchRecursive();
    this.watchers = new Map();
    this.files = new Set();
    this.pending = new Set();
    this.timers = { change: null, review: null, loose: null, paths: null };
    this.looseChange = false;
    this.reviewSeenAt = 0;
    this.startedAt = Date.now();
    this.closed = false;
    const scopes = options.paths?.length ? options.paths : ['.'];
    for (const spec of scopes) this.watchScope(spec);
    this.watchGit();
    this.watchOne(path.resolve(this.root, runs.logDir('.')));
    this.watchOne(path.resolve(this.root, runs.runsDir('.')));
    this.watchOne(path.resolve(this.root, REVIEW_DIR));
    // A recursive watch of the root has it already, and an open handle can
    // keep Windows from deleting the directory
    if (!this.recursive) this.watchOne(path.join(this.root, 'node_modules'));
  }

  // `.git` of a linked worktree is a file, its state lives in other places
  watchGit() {
    const dirs = resolveGitDirs(this.root);
    this.gitBases = dirs && dirs.linked ? [dirs.gitDir, dirs.commonDir] : [];
    const { gitDir, commonDir } = dirs ?? {};
    const dot = path.resolve(this.root, '.git');
    for (const base of new Set([gitDir ?? dot, commonDir ?? dot])) {
      this.watchOne(base);
      this.watchOne(path.join(base, 'refs'));
      this.watchOne(path.join(base, 'logs'));
    }
  }

  // Events of the git directories are reported as paths of `.git`
  relOf(full) {
    for (const base of this.gitBases) {
      const inside = relInside(base, full);
      if (inside === null) continue;
      return posixRel(path.join('.git', inside));
    }
    return posixRel(path.relative(this.root, full));
  }

  schedule(key, fire) {
    if (this.closed || !fire) return;
    this.clearTimer(key);
    this.timers[key] = setTimeout(() => {
      this.timers[key] = null;
      if (!this.closed) fire();
    }, this.debounceMs);
    this.timers[key].unref();
  }

  clearTimer(key) {
    if (this.timers[key] !== null) clearTimeout(this.timers[key]);
    this.timers[key] = null;
  }

  reviewBurst() {
    if (!this.reviewSeenAt) return false;
    const hold = Math.max(this.debounceMs * 2, REVIEW_HOLD_MS);
    return Date.now() - this.reviewSeenAt < hold;
  }

  flushPaths() {
    if (!this.pending.size) return;
    const list = [...this.pending];
    this.pending.clear();
    if (this.onPaths) this.onPaths(list);
  }

  scheduleChange(loose = false) {
    const idle = this.timers.change === null;
    this.looseChange = loose && (idle || this.looseChange);
    this.schedule('change', () => {
      if (this.looseChange && this.reviewBurst()) return;
      this.flushPaths();
      if (this.onChange) this.onChange();
    });
  }

  scheduleUnnamed() {
    if (this.reviewBurst()) return;
    this.pending.add(UNKNOWN_PATH);
    this.schedule('loose', () => {
      if (!this.reviewBurst()) this.scheduleChange(true);
    });
  }

  dropLooseChange() {
    this.clearTimer('loose');
    if (this.looseChange) this.clearTimer('change');
  }

  // Only the root takes the watcher with it. Another directory can come back,
  // and the rest of the tree is still there.
  onDirGone(dir) {
    if (!hasFile(this.root)) {
      this.close();
      if (this.onPaths) this.onPaths([UNKNOWN_PATH]);
      return;
    }
    this.dropWatcher(dir);
    const rel = this.relOf(dir);
    if (ignoredRel(rel)) return;
    this.pending.add(rel);
    if (isRunsRel(rel)) this.schedule('paths', () => this.flushPaths());
    else this.scheduleChange();
  }

  dropWatcher(target) {
    const watcher = this.watchers.get(target);
    if (!watcher) return;
    this.watchers.delete(target);
    closeWatcher(watcher);
  }

  onEvent(dir, eventType, filename) {
    if (this.closed) return;
    // Windows keeps reporting a directory after it was deleted, forever
    if (!hasFile(dir)) {
      return void this.onDirGone(dir);
    }
    const name = filename ? `${filename}` : '';
    let rel = '';
    if (name) {
      rel = this.relOf(path.join(dir, name));
    }
    const wanted = this.files.has(rel);
    if (isRunsRel(rel)) {
      this.pending.add(rel);
      if (name && eventType === 'rename') {
        this.watchNewDir(path.join(dir, name));
      }
      return void this.schedule('paths', () => this.flushPaths());
    }
    if (isReviewEvent(this.root, dir, name)) {
      this.reviewSeenAt = Date.now();
      this.dropLooseChange();
      this.schedule('review', this.onReview);
      if (!wanted) return;
    }
    if (rel && this.matchReview && this.matchReview(rel)) {
      this.pending.add(rel);
      return void this.schedule('paths', () => this.flushPaths());
    }
    if (!name) return void this.scheduleUnnamed();
    const full = path.join(dir, name);
    if (eventType === 'rename' && FLAT_DIRS.includes(path.basename(full))) {
      this.watchNewDir(full);
    }
    if (!wanted && ignoredRel(rel)) return;
    if (isOwnDirEvent(dir, name)) return;
    if (unchangedSince(full, this.startedAt)) return;
    if (eventType === 'rename') this.watchNewDir(full);
    this.pending.add(rel);
    this.scheduleChange();
  }

  watchOne(target, recursive = false) {
    if (this.closed || this.watchers.has(target)) return;
    try {
      const options = { persistent: false, encoding: 'utf8', recursive };
      const watcher = fs.watch(target, options, (eventType, filename) => {
        this.onEvent(target, eventType, filename);
      });
      watcher.unref();
      watcher.on('error', () => {});
      this.watchers.set(target, watcher);
    } catch {
      // missing path or too many watchers
    }
  }

  watchTree(dir) {
    this.watchOne(dir, this.recursive);
    if (this.recursive) return;
    for (const entry of listEntries(dir)) {
      if (!entry.isDirectory() || skipDirName(entry.name)) continue;
      this.watchTree(path.join(dir, entry.name));
    }
  }

  watchNewDir(full) {
    if (this.recursive) return;
    try {
      if (!fs.statSync(full).isDirectory()) return;
    } catch {
      return;
    }
    // The directory can replace a deleted one whose watchers are still here
    const inside = `${full}${path.sep}`;
    const targets = [...this.watchers.keys()];
    const isStale = (target) => target === full || target.startsWith(inside);
    for (const target of targets.filter(isStale)) this.dropWatcher(target);
    const name = path.basename(full);
    if (FLAT_DIRS.includes(name)) {
      this.watchOne(full);
      // Its first plan can be older than the watch
      if (name === REVIEW_DIR) this.schedule('review', this.onReview);
    } else if (!skipDirName(name)) {
      this.watchTree(full);
    }
  }

  watchScope(spec) {
    const target = path.resolve(this.root, spec);
    this.watchOne(path.resolve(target, REVIEW_DIR));
    try {
      if (fs.statSync(target).isDirectory()) return void this.watchTree(target);
    } catch {
      // watch the parent until the path appears
    }
    this.watchOne(path.dirname(target));
  }

  watchFiles(rels) {
    this.files = new Set();
    for (const rel of rels) {
      if (!rel) continue;
      const full = path.resolve(this.root, rel);
      this.files.add(posixRel(path.relative(this.root, full)));
      this.watchOne(path.dirname(full));
    }
  }

  close() {
    this.closed = true;
    for (const key of Object.keys(this.timers)) this.clearTimer(key);
    this.pending.clear();
    for (const watcher of this.watchers.values()) closeWatcher(watcher);
    this.watchers.clear();
  }
}

module.exports = {
  DEBOUNCE_MS,
  UNKNOWN_PATH,
  MODULES_STAMP,
  NPM_FILES,
  canWatchRecursive,
  ignoredRel,
  isOwnDirEvent,
  unchangedSince,
  DiskWatcher,
};

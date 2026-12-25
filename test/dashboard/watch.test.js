'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { Session } = require('../../lib/session/session.js');
const itemsModule = require('../../lib/session/items.js');
const { restoredIndex, alignLoadedItems } = itemsModule;
const watch = require('../../lib/dashboard/watch.js');
const { ignoredRel, isOwnDirEvent, unchangedSince } = watch;
const { DiskWatcher, DEBOUNCE_MS } = watch;
const helpers = require('../helpers.js');
const { uiSink, tempDir, wait, waitUntil, removeTree } = helpers;

const startWatcher = async (options) => {
  await wait(20);
  return new DiskWatcher(options);
};

const sampleItem = (name, extra = {}) => ({
  origin: extra.origin ?? 'unstaged',
  file: {
    oldPath: name,
    newPath: name,
    isNew: false,
    isDeleted: false,
    isBinary: false,
    preamble: [`diff --git a/${name} b/${name}`],
    hunks: [],
  },
  hunk: {
    oldStart: extra.oldStart ?? 1,
    oldCount: 1,
    newStart: extra.newStart ?? 1,
    newCount: 1,
    header: '@@ -1,1 +1,1 @@',
    lines: [{ type: 'add', text: extra.text ?? 'x', noNl: false, blockId: 0 }],
  },
  blockId: 0,
});

const mockRepo = (initial, top) => {
  let current = [...initial];
  return {
    load: () => ({ top, items: [...current], branch: 'main' }),
    setItems: (next) => {
      current = [...next];
    },
  };
};

const openWatched = async (list, extra = {}) => {
  const cwd = extra.cwd ?? tempDir('reslop-watch-');
  const repo = extra.repo ?? mockRepo(list, cwd);
  const session = new Session({
    color: false,
    startPane: extra.startPane ?? 'diff',
    ...extra,
    cwd,
    stdout: extra.stdout ?? uiSink(),
    repo,
  });
  await session.load();
  return { session, repo, cwd };
};

for (const recursive of [false, true]) {
  const name = `disk watcher reports skipped item files (${recursive})`;
  test(name, async () => {
    const root = tempDir('reslop-watch-');
    fs.mkdirSync(path.join(root, '.git'));
    fs.mkdirSync(path.join(root, 'dist'));
    const built = path.join(root, 'dist', 'out.js');
    const other = path.join(root, 'dist', 'other.js');
    fs.writeFileSync(built, 'x\n');
    fs.writeFileSync(other, 'x\n');
    let count = 0;
    const watcher = await startWatcher({
      root,
      recursive,
      debounceMs: 20,
      onChange: () => {
        count += 1;
      },
    });
    try {
      watcher.watchFiles(['dist/out.js']);
      await wait(60);
      fs.writeFileSync(other, 'y\n');
      await wait(150);
      assert.equal(count, 0);
      fs.writeFileSync(built, 'y\n');
      assert.equal(await waitUntil(() => count >= 1, 1000), true);
    } finally {
      watcher.close();
    }
  });
}

const npmReloadRepo = (top, gitItem, extras) => ({
  load: async (_dir, _paths, options = {}) => ({
    top,
    items: [gitItem],
    pending: options.deferExtras === true,
  }),
  loadExtras: async () => {
    extras.count += 1;
    return {
      top,
      items: [gitItem],
      pending: false,
      auditMap: { lodash: extras.count },
      outdatedMap: null,
    };
  },
});

test('only Windows and macOS watch a tree with one recursive watch', () => {
  const { canWatchRecursive } = watch;
  assert.equal(canWatchRecursive('win32'), true);
  assert.equal(canWatchRecursive('darwin'), true);
  assert.equal(canWatchRecursive('linux'), false);
});

const pathsWatcher = async (root) => {
  const seen = new Set();
  const onPaths = (paths) => {
    for (const rel of paths) seen.add(rel);
  };
  const watcher = await startWatcher({ root, debounceMs: 20, onPaths });
  await wait(60);
  const sees = (rel) => waitUntil(() => seen.has(rel));
  return { watcher, seen, sees };
};

test('disk watcher outlives a deleted directory', async () => {
  const root = tempDir('reslop-watch-');
  for (const name of ['.git', '.log', 'src']) {
    fs.mkdirSync(path.join(root, name));
  }
  const nested = path.join(root, 'src', 'a.js');
  fs.writeFileSync(nested, 'x\n');
  const { watcher, seen, sees } = await pathsWatcher(root);
  try {
    await removeTree(path.join(root, '.log'));
    await removeTree(path.join(root, 'src'));
    await wait(150);
    assert.equal(watcher.closed, false);
    fs.writeFileSync(path.join(root, 'b.js'), 'x\n');
    assert.ok(await sees('b.js'));
    fs.mkdirSync(path.join(root, 'src'));
    await wait(150);
    seen.clear();
    fs.writeFileSync(nested, 'y\n');
    assert.ok(await sees('src/a.js'));
  } finally {
    watcher.close();
    await removeTree(root);
  }
});

test('disk watcher sees a root file after a save by rename', async () => {
  const root = tempDir('reslop-watch-');
  fs.mkdirSync(path.join(root, '.git'));
  const file = path.join(root, 'package.json');
  fs.writeFileSync(file, '{}\n');
  const { watcher, seen, sees } = await pathsWatcher(root);
  try {
    for (const text of ['one', 'two', 'three']) {
      const temp = path.join(root, `${text}.tmp`);
      fs.writeFileSync(temp, text);
      fs.renameSync(temp, file);
      assert.ok(await sees('package.json'), text);
      await wait(150);
      seen.clear();
    }
  } finally {
    watcher.close();
    await removeTree(root);
  }
});

test('disk watcher reports a plan in a new plan directory', async () => {
  const root = tempDir('reslop-watch-');
  fs.mkdirSync(path.join(root, '.git'));
  let reviews = 0;
  const onReview = () => {
    reviews += 1;
  };
  const watcher = await startWatcher({ root, debounceMs: 20, onReview });
  try {
    await wait(60);
    fs.mkdirSync(path.join(root, '.plan'));
    await wait(250);
    reviews = 0;
    fs.writeFileSync(path.join(root, '.plan', '2026-09-23-00.md'), 'x\n');
    assert.ok(await waitUntil(() => reviews >= 1));
  } finally {
    watcher.close();
    await removeTree(root);
  }
});

test('disk watcher watches nested files when recursive is off', async () => {
  const root = tempDir('reslop-watch-');
  fs.mkdirSync(path.join(root, 'src'));
  fs.mkdirSync(path.join(root, '.git'));
  const nested = path.join(root, 'src', 'nested.js');
  fs.writeFileSync(nested, 'x\n');
  let count = 0;
  const watcher = await startWatcher({
    root,
    recursive: false,
    debounceMs: 20,
    onChange: () => {
      count += 1;
    },
  });
  try {
    await wait(60);
    fs.writeFileSync(nested, 'y\n');
    assert.equal(await waitUntil(() => count >= 1, 1000), true);
  } finally {
    watcher.close();
  }
});

test('the disk watcher reports changed paths and run records', async () => {
  const root = tempDir('reslop-watch-');
  await wait(20);
  const seen = new Set();
  let changes = 0;
  const watcher = new DiskWatcher({
    root,
    debounceMs: 30,
    onChange: () => {
      changes += 1;
    },
    onPaths: (paths) => {
      for (const rel of paths) seen.add(rel);
    },
  });
  try {
    await wait(50);
    fs.writeFileSync(path.join(root, 'a.js'), 'x\n');
    assert.ok(await waitUntil(() => seen.has('a.js')));
    assert.ok(changes >= 1);
    // macOS can report the write again after the debounce
    await wait(250);
    const before = changes;
    fs.mkdirSync(path.join(root, '.log', '.runs'), { recursive: true });
    await wait(60);
    fs.writeFileSync(path.join(root, '.log', '.runs', '1-2.json'), '{}');
    assert.ok(await waitUntil(() => seen.has('.log/.runs/1-2.json')));
    await wait(120);
    assert.equal(changes, before);
  } finally {
    watcher.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('events for paths untouched since watch start are stale', async () => {
  const cwd = tempDir('reslop-watch-');
  const file = path.join(cwd, 'a.js');
  fs.writeFileSync(file, 'x\n');
  await wait(20);
  const since = Date.now();
  assert.equal(unchangedSince(file, since), true);
  assert.equal(unchangedSince(cwd, since), true);
  assert.equal(unchangedSince(path.join(cwd, 'gone.js'), since), false);
  await wait(20);
  fs.writeFileSync(file, 'y\n');
  assert.equal(unchangedSince(file, since), false);
});

test('ignoredRel skips review, modules, and git internals', () => {
  assert.equal(ignoredRel('.plan/x.md'), true);
  assert.equal(ignoredRel('node_modules/x'), true);
  assert.equal(ignoredRel('.git/objects/aa'), true);
  assert.equal(ignoredRel('.git/index.lock'), true);
  assert.equal(ignoredRel('.git/COMMIT_EDITMSG'), true);
  assert.equal(ignoredRel('.git/index'), false);
  assert.equal(ignoredRel('.git/HEAD'), false);
  assert.equal(ignoredRel('.git/logs/HEAD'), false);
  assert.equal(ignoredRel('.git/refs/heads/main'), false);
  assert.equal(ignoredRel('src/a.js'), false);
  assert.equal(ignoredRel('src\\a.js'), false);
  assert.equal(ignoredRel('.git\\index.lock'), true);
  assert.equal(ignoredRel('a.js.swp'), true);
  assert.equal(ignoredRel('yarn.lock'), false);
  assert.equal(ignoredRel('crates/one/Cargo.lock'), false);
});

test('own directory event is not a file change', () => {
  const cwd = tempDir('reslop-watch-');
  const base = path.basename(cwd);
  assert.equal(isOwnDirEvent(cwd, base), true);
  assert.equal(isOwnDirEvent(cwd, `./${base}`), true);
  fs.writeFileSync(path.join(cwd, 'a.js'), 'x\n');
  assert.equal(isOwnDirEvent(cwd, 'a.js'), false);
  assert.equal(isOwnDirEvent(cwd, ''), false);
});

test('review markdown notifies onReview and not onChange', async () => {
  const root = tempDir('reslop-watch-');
  fs.mkdirSync(path.join(root, '.git'));
  fs.mkdirSync(path.join(root, '.plan'));
  const file = path.join(root, '.plan', '2026-09-23-00.md');
  fs.writeFileSync(file, '---\nstatus: editing\n---\n');
  let changes = 0;
  let reviews = 0;
  const watcher = await startWatcher({
    root,
    recursive: false,
    debounceMs: 20,
    onChange: () => {
      changes += 1;
    },
    onReview: () => {
      reviews += 1;
    },
  });
  await wait(60);
  const body = '---\nstatus: editing\n---\n\n## TODOs\n\n- [ ] gamma\n';
  fs.writeFileSync(file, body);
  assert.equal(await waitUntil(() => reviews >= 1, 1000), true);
  await wait(250);
  assert.equal(changes, 0);
  watcher.close();
});

test('restoredIndex keeps the same changed lines when headers collide', () => {
  const here = sampleItem('f.js', { origin: 'staged', text: 'aaa' });
  const other = sampleItem('f.js', { origin: 'staged', text: 'bbb' });
  const remain = sampleItem('f.js', { text: 'aaa' });
  assert.equal(restoredIndex([other, remain], here), 1);
});

test('ignoreWatch skips the next disk reload', async () => {
  const a = sampleItem('a.js');
  const b = sampleItem('b.js');
  const { session, repo } = await openWatched([a]);
  session.uiOpen = true;
  session.lifecycle.ignoreWatch();
  repo.setItems([a, b]);
  session.lifecycle.onDiskChange();
  await session.ops.idle();
  assert.equal(session.items.length, 1);
});

test('alignLoadedItems prefers changed lines over hunk headers', () => {
  const first = sampleItem('f.js', { text: 'aaa' });
  const second = sampleItem('f.js', { text: 'bbb' });
  second.blockId = 1;
  second.hunk = {
    ...second.hunk,
    lines: [{ type: 'add', text: 'bbb', noNl: false, blockId: 1 }],
  };
  const staged = sampleItem('f.js', { origin: 'staged', text: 'bbb' });
  const remain = sampleItem('f.js', { text: 'aaa' });
  const ordered = alignLoadedItems([first, second], [staged, remain]);
  assert.equal(ordered[0].hunk.lines[0].text, 'aaa');
  assert.equal(ordered[0].origin, 'unstaged');
  assert.equal(ordered[1].hunk.lines[0].text, 'bbb');
  assert.equal(ordered[1].origin, 'staged');
});

test('alignLoadedItems keeps order when origin and headers change', () => {
  const prevA = sampleItem('a.js', { text: 'a' });
  const prevB = sampleItem('b.js', { text: 'b' });
  const prevC = sampleItem('c.js', { text: 'c' });
  const nextB = sampleItem('b.js', {
    origin: 'staged',
    text: 'b',
    oldStart: 8,
    newStart: 8,
  });
  const nextA = sampleItem('a.js', { text: 'a' });
  const nextC = sampleItem('c.js', { text: 'c' });
  const prev = [prevA, prevB, prevC];
  const next = [nextB, nextA, nextC];
  const ordered = alignLoadedItems(prev, next);
  assert.deepEqual(
    ordered.map((item) => item.file.newPath),
    ['a.js', 'b.js', 'c.js'],
  );
  assert.equal(ordered[1].origin, 'staged');
  assert.equal(ordered[1].hunk.oldStart, 8);
});

test('watch reload keeps item order after origin change', async () => {
  const a = sampleItem('a.js', { text: 'a' });
  const b = sampleItem('b.js', { text: 'b' });
  const c = sampleItem('c.js', { text: 'c' });
  const { session, repo } = await openWatched([a, b, c]);
  session.uiOpen = true;
  session.index = 1;
  repo.setItems([{ ...b, origin: 'staged' }, a, c]);
  session.lifecycle.onDiskChange();
  await session.ops.idle();
  assert.deepEqual(
    session.items.map((item) => item.file.newPath),
    ['a.js', 'b.js', 'c.js'],
  );
  assert.equal(session.items[1].origin, 'staged');
  assert.equal(session.current().file.newPath, 'b.js');
});

test('restoredIndex keeps a shifted hunk on the same file', () => {
  const before = sampleItem('a.js', { oldStart: 1, newStart: 1 });
  const moved = sampleItem('a.js', { oldStart: 40, newStart: 40 });
  const other = sampleItem('b.js');
  assert.equal(restoredIndex([moved, other], before), 0);
  assert.equal(restoredIndex([other, moved], before), 1);
});

test('disk watch reloads without leaving the current screen', async () => {
  const a = sampleItem('a.js');
  const b = sampleItem('b.js');
  const c = sampleItem('c.js');
  const { session, repo } = await openWatched([a, b]);
  session.uiOpen = true;
  session.dispatch('next');
  await session.ops.idle();
  session.scroll = 6;
  session.selection = { start: { x: 1, y: 1 }, end: { x: 2, y: 1 } };
  session.dismissed.add('unstaged:gone.js:1:1:0');
  session.status = 'staged';
  repo.setItems([a, b, c]);
  session.lifecycle.onDiskChange();
  await session.ops.idle();
  assert.equal(session.pane, 'diff');
  assert.equal(session.current().file.newPath, 'b.js');
  assert.equal(session.scroll, 6);
  assert.deepEqual(session.selection, {
    start: { x: 1, y: 1 },
    end: { x: 2, y: 1 },
  });
  assert.equal(session.items.length, 3);
  assert.equal(session.dismissed.size, 1);
  assert.equal(session.status, 'staged');
  assert.equal(session.busy, '');
  assert.equal(session.mode, 'review');
});

test('disk watch keeps the files pane on the same path', async () => {
  const a = sampleItem('a.js');
  const b = sampleItem('b.js');
  const extra = sampleItem('0.js');
  const { session, repo } = await openWatched([a, b], { startPane: 'files' });
  session.uiOpen = true;
  session.dispatch('next');
  session.dispatch('prev');
  assert.equal(session.fileList()[session.fileCursor].path, 'a.js');
  repo.setItems([extra, a, b]);
  session.lifecycle.onDiskChange();
  await session.ops.idle();
  assert.equal(session.pane, 'files');
  assert.equal(session.fileList()[session.fileCursor].path, 'a.js');
  assert.equal(session.busy, '');
});

test('disk watch follows a hunk whose line numbers moved', async () => {
  const before = sampleItem('a.js', { oldStart: 1, newStart: 1 });
  const moved = sampleItem('a.js', { oldStart: 12, newStart: 12, text: 'y' });
  const { session, repo } = await openWatched([before]);
  session.uiOpen = true;
  session.scroll = 4;
  repo.setItems([moved]);
  session.lifecycle.onDiskChange();
  await session.ops.idle();
  assert.equal(session.current().hunk.newStart, 12);
  assert.equal(session.current().file.newPath, 'a.js');
  assert.equal(session.scroll, 4);
  assert.equal(session.pane, 'diff');
});

test('compose defers disk reload until the editor closes', async () => {
  const a = sampleItem('a.js');
  const b = sampleItem('b.js');
  const { session, repo } = await openWatched([a]);
  session.uiOpen = true;
  session.dispatch('blockTask');
  repo.setItems([a, b]);
  session.lifecycle.onDiskChange();
  await session.ops.idle();
  assert.equal(session.mode, 'compose');
  assert.equal(session.items.length, 1);
  assert.equal(session.editor.text, '');
  session.handleEvent({ type: 'key', key: 'escape' });
  assert.equal(session.mode, 'review');
  await wait(DEBOUNCE_MS + 50);
  assert.equal(session.items.length, 2);
  assert.equal(session.current().file.newPath, 'a.js');
});

test('busy git work defers disk reload', async () => {
  const a = sampleItem('a.js');
  const b = sampleItem('b.js');
  const { session, repo } = await openWatched([a]);
  session.uiOpen = true;
  session.gitBusy = true;
  repo.setItems([a, b]);
  session.lifecycle.onDiskChange();
  await session.ops.idle();
  assert.equal(session.items.length, 1);
  session.gitBusy = false;
  await wait(DEBOUNCE_MS + 50);
  assert.equal(session.items.length, 2);
});

test('npm extras do not block a disk reload', async () => {
  const a = sampleItem('a.js');
  const b = sampleItem('b.js');
  const { session, repo } = await openWatched([a]);
  session.uiOpen = true;
  session.busy = 'checking npm';
  repo.setItems([a, b]);
  session.lifecycle.onDiskChange();
  await session.ops.idle();
  assert.equal(session.items.length, 2);
  assert.equal(session.pane, 'diff');
});

test('disk watcher keeps a code change during a review write', async () => {
  const root = tempDir('reslop-watch-');
  fs.mkdirSync(path.join(root, '.git'));
  fs.mkdirSync(path.join(root, '.plan'));
  const review = path.join(root, '.plan', '2026-09-23-00.md');
  const code = path.join(root, 'a.js');
  fs.writeFileSync(review, '---\nstatus: editing\n---\n');
  fs.writeFileSync(code, 'x\n');
  let changes = 0;
  let reviews = 0;
  const watcher = await startWatcher({
    root,
    recursive: false,
    debounceMs: 20,
    onChange: () => {
      changes += 1;
    },
    onReview: () => {
      reviews += 1;
    },
  });
  try {
    await wait(60);
    fs.writeFileSync(review, '---\nstatus: partial\n---\n');
    fs.writeFileSync(code, 'y\n');
    assert.equal(await waitUntil(() => reviews >= 1, 1000), true);
    assert.equal(await waitUntil(() => changes >= 1, 1000), true);
  } finally {
    watcher.close();
  }
});

test('leaving todos reloads the file list', async () => {
  const a = sampleItem('a.js');
  const b = sampleItem('b.js');
  const { session, repo } = await openWatched([a]);
  session.uiOpen = true;
  session.composer.tasks.openTasksPage();
  repo.setItems([a, b]);
  session.handleEvent({ type: 'key', key: 'escape' });
  await session.ops.idle();
  assert.equal(session.pane, 'files');
  assert.equal(session.tasksOpen, false);
  assert.equal(session.items.length, 2);
});

test('editing a todo applies a deferred reload on exit', async () => {
  const a = sampleItem('a.js');
  const b = sampleItem('b.js');
  const { session, repo } = await openWatched([a]);
  session.uiOpen = true;
  session.composer.tasks.openTasksPage();
  session.composer.tasks.newTask();
  assert.equal(session.mode, 'compose');
  repo.setItems([a, b]);
  session.lifecycle.onDiskChange();
  await session.ops.idle();
  assert.equal(session.items.length, 1);
  session.handleEvent({ type: 'key', key: 'escape' });
  await session.ops.idle();
  assert.equal(session.pane, 'files');
  assert.equal(session.items.length, 2);
});

test('review file change merges into the open todo list', async () => {
  const { session } = await openWatched([sampleItem('a.js')]);
  session.uiOpen = true;
  session.dispatch('tasks');
  session.pushInput('alpha');
  session.handleEvent({ type: 'key', key: 'escape' });
  session.notes.addTask('TODOs', 'beta');
  const file = session.notes.reviewPath;
  const md = fs.readFileSync(file, 'utf8');
  const next = md.replace('- [ ] alpha\n', '- [ ] alpha\n- [ ] gamma\n');
  fs.writeFileSync(file, next);
  session.lifecycle.applyReviewChange();
  const texts = session.notes.tasks.map((todo) => todo.text);
  assert.deepEqual(texts, ['alpha', 'gamma', 'beta']);
});

test('external todo edits replace the line instead of stacking', async () => {
  const { session } = await openWatched([sampleItem('a.js')]);
  session.uiOpen = true;
  session.dispatch('tasks');
  session.pushInput('one');
  session.handleEvent({ type: 'key', key: 'escape' });
  session.notes.addTask('TODOs', 'beta');
  const edited = session.notes.tasks[0].id;
  const file = session.notes.reviewPath;
  const writeLine = (text) => {
    const md = fs.readFileSync(file, 'utf8');
    const next = md.replace(/- \[ \] one[^\n]*\n/, `- [ ] ${text}\n`);
    fs.writeFileSync(file, next);
    session.lifecycle.applyReviewChange();
  };
  writeLine('one three');
  writeLine('one three four');
  writeLine('one three four five');
  const texts = session.notes.tasks.map((todo) => todo.text);
  assert.deepEqual(texts, ['one three four five', 'beta']);
  assert.equal(session.notes.tasks[0].id, edited);
});

test('leaving branches reloads the file list', async () => {
  const a = sampleItem('a.js');
  const b = sampleItem('b.js');
  const { session, repo } = await openWatched([a], { startPane: 'branches' });
  session.uiOpen = true;
  repo.setItems([a, b]);
  session.handleEvent({ type: 'key', key: 'escape' });
  await session.ops.idle();
  assert.equal(session.pane, 'files');
  assert.equal(session.items.length, 2);
});

test('commits pane reloads when HEAD moves outside reslop', async () => {
  const cwd = tempDir('reslop-watch-');
  fs.mkdirSync(path.join(cwd, '.git', 'logs'), { recursive: true });
  const logHead = path.join(cwd, '.git', 'logs', 'HEAD');
  fs.writeFileSync(logHead, 'old\n');
  let commitList = [
    { sha: 'aaa', shortSha: 'aaa', subject: 'first', pending: false },
  ];
  const repo = {
    load: () => ({ top: cwd, items: [], branch: 'main' }),
    listCommits: () => commitList,
  };
  const { session } = await openWatched([], { cwd, repo, startPane: 'files' });
  session.uiOpen = true;
  session.pushInput('c');
  await session.ops.idle();
  assert.equal(session.pane, 'commits');
  assert.equal(session.view().commits[1].subject, 'first');
  commitList = [
    { sha: 'bbb', shortSha: 'bbb', subject: 'second', pending: false },
    { sha: 'aaa', shortSha: 'aaa', subject: 'first', pending: false },
  ];
  fs.appendFileSync(logHead, 'new\n');
  session.lifecycle.onDiskChange();
  await session.ops.idle();
  assert.equal(session.view().commits[1].subject, 'second');
});

test('async disk watch does not flash a loading state', async () => {
  const a = sampleItem('a.js');
  const b = sampleItem('b.js');
  const cwd = tempDir('reslop-watch-');
  let list = [a];
  const { session } = await openWatched([a], {
    cwd,
    repo: {
      load: async () => ({
        top: cwd,
        items: [...list],
        branch: 'main',
      }),
    },
  });
  session.uiOpen = true;
  session.scroll = 3;
  list = [a, b];
  await new Promise((resolve) => {
    session.refreshFromRepo({
      keepView: true,
      quiet: true,
      afterLoad: resolve,
    });
  });
  assert.equal(session.items.length, 2);
  assert.equal(session.scroll, 3);
  assert.equal(session.busy, '');
  assert.equal(session.status, '');
  assert.equal(session.pane, 'diff');
});

test('watch reload skips npm extras if package files are same', async () => {
  const gitItem = sampleItem('a.js');
  const extraItem = sampleItem('package.json');
  extraItem.dep = { change: { name: 'lodash', section: 'dependencies' } };
  const cwd = tempDir('reslop-watch-');
  fs.writeFileSync(path.join(cwd, 'package.json'), '{}\n');
  let extras = 0;
  const { session } = await openWatched([gitItem], {
    cwd,
    audit: true,
    repo: {
      load: async (_dir, _paths, options = {}) => {
        const loaded = [gitItem];
        if (options.auditMap || options.outdatedMap) loaded.push(extraItem);
        return {
          top: cwd,
          items: loaded,
          pending: options.deferExtras === true,
        };
      },
      loadExtras: async () => {
        extras += 1;
        return {
          top: cwd,
          items: [gitItem, extraItem],
          pending: false,
          auditMap: { lodash: 1 },
          outdatedMap: null,
        };
      },
    },
  });
  session.uiOpen = true;
  session.loader.didLoad = false;
  await session.openLoad();
  assert.equal(extras, 1);
  assert.equal(session.items.length, 2);
  await new Promise((resolve) => {
    session.refreshFromRepo({
      keepView: true,
      quiet: true,
      afterLoad: resolve,
    });
  });
  assert.equal(extras, 1);
  assert.equal(session.items.length, 2);
  assert.equal(session.busy, '');
});

test('watch reload runs npm extras when package.json changes', async () => {
  const gitItem = sampleItem('a.js');
  const cwd = tempDir('reslop-watch-');
  const pkg = path.join(cwd, 'package.json');
  fs.writeFileSync(pkg, '{}\n');
  let extras = 0;
  const { session } = await openWatched([gitItem], {
    cwd,
    audit: true,
    repo: {
      load: async (_dir, _paths, options = {}) => ({
        top: cwd,
        items: [gitItem],
        pending: options.deferExtras === true,
      }),
      loadExtras: async () => {
        extras += 1;
        return {
          top: cwd,
          items: [gitItem],
          pending: false,
          auditMap: { lodash: extras },
          outdatedMap: null,
        };
      },
    },
  });
  session.uiOpen = true;
  session.loader.didLoad = false;
  await session.openLoad();
  assert.equal(extras, 1);
  fs.writeFileSync(pkg, '{"name":"demo"}\n');
  await new Promise((resolve) => {
    session.refreshFromRepo({
      keepView: true,
      quiet: true,
      afterLoad: resolve,
    });
  });
  assert.equal(extras, 2);
});

test('source reload skips npm extras when packages are unchanged', async () => {
  const gitItem = sampleItem('a.js');
  const cwd = tempDir('reslop-watch-');
  fs.writeFileSync(path.join(cwd, 'package.json'), '{}\n');
  const extras = { count: 0 };
  const { session } = await openWatched([gitItem], {
    cwd,
    audit: true,
    repo: npmReloadRepo(cwd, gitItem, extras),
  });
  session.uiOpen = true;
  session.loader.didLoad = false;
  await session.openLoad();
  assert.equal(extras.count, 1);
  await new Promise((resolve) => {
    session.reloadAfterChange(resolve);
  });
  await waitUntil(() => session.busy === '');
  assert.equal(extras.count, 1);
  await new Promise((resolve) => {
    session.refreshFromRepo({ afterLoad: resolve });
  });
  await waitUntil(() => session.busy === '');
  assert.equal(extras.count, 1);
});

test('nested package.json reload runs npm extras', async () => {
  const rel = 'packages/app/package.json';
  const gitItem = sampleItem(rel);
  const cwd = tempDir('reslop-watch-');
  const pkg = path.join(cwd, rel);
  fs.mkdirSync(path.dirname(pkg), { recursive: true });
  fs.writeFileSync(pkg, '{}\n');
  const extras = { count: 0 };
  const { session } = await openWatched([gitItem], {
    cwd,
    audit: true,
    repo: npmReloadRepo(cwd, gitItem, extras),
  });
  session.uiOpen = true;
  session.loader.didLoad = false;
  await session.openLoad();
  assert.equal(extras.count, 1);
  fs.writeFileSync(pkg, '{"name":"app"}\n');
  await new Promise((resolve) => {
    session.reloadAfterChange(resolve);
  });
  await waitUntil(() => session.busy === '');
  assert.equal(extras.count, 2);
});

'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');

const { LoadCoordinator } = require('../../lib/session/lifecycle.js');
const { isAbort } = require('../../lib/common/process.js');
const { Session } = require('../../lib/session/session.js');
const helpers = require('../helpers.js');
const { uiSink, sampleHunk, tempDir, waitUntil } = helpers;
const { openSession } = require('../session-helpers.js');

const sampleItem = (name) => ({
  origin: 'unstaged',
  file: {
    oldPath: name,
    newPath: name,
    isNew: false,
    isDeleted: false,
    isBinary: false,
    preamble: [`diff --git a/${name} b/${name}`],
    hunks: [],
  },
  hunk: sampleHunk([{ type: 'add', text: 'x', noNl: false, blockId: 0 }]),
  blockId: 0,
});

const emptySession = (extra = {}) => {
  const cwd = extra.cwd ?? tempDir('reslop-ui-');
  const load = async () => ({ top: cwd, items: [] });
  const repo = extra.repo ?? { load };
  return new Session({
    stdout: uiSink(),
    color: false,
    ...extra,
    cwd,
    repo,
  });
};

test('isAbort recognizes ABORT codes', () => {
  assert.equal(isAbort({ code: 'ABORT' }), true);
  assert.equal(isAbort(new Error('nope')), false);
});

test('stale generation is not accepted after bump', () => {
  const loader = new LoadCoordinator();
  const first = loader.bump();
  const second = loader.bump();
  assert.equal(loader.isCurrent(first), false);
  assert.equal(loader.isCurrent(second), true);
});

test('abort replaces the signal and marks the old one aborted', () => {
  const loader = new LoadCoordinator();
  loader.bump();
  const first = loader.signal;
  loader.bump();
  assert.equal(first.aborted, true);
  assert.equal(loader.signal.aborted, false);
});

test('a slow load cannot replace a newer load', async () => {
  let finishA = null;
  const gateA = new Promise((resolve) => {
    finishA = resolve;
  });
  let calls = 0;
  const oldItem = sampleItem('old.js');
  const newItem = sampleItem('new.js');
  const cwd = tempDir('reslop-ui-');
  const session = new Session({
    cwd,
    stdout: uiSink(),
    color: false,
    startPane: 'files',
    repo: {
      load: async () => {
        calls += 1;
        if (calls === 1) {
          await gateA;
          return { top: cwd, items: [oldItem] };
        }
        return { top: cwd, items: [newItem] };
      },
    },
  });
  session.uiOpen = true;
  const first = session.openLoad();
  session.refreshFromRepo();
  finishA();
  await first;
  await new Promise((resolve) => {
    setImmediate(resolve);
  });
  assert.deepEqual(
    session.items.map((item) => item.file.newPath),
    ['new.js'],
  );
});

test('reset invalidates generations without reusing them', () => {
  const loader = new LoadCoordinator();
  const old = loader.bump();
  const signal = loader.signal;

  loader.reset();
  const current = loader.bump();

  assert.equal(signal.aborted, true);
  assert.equal(loader.isCurrent(old), false);
  assert.equal(loader.isCurrent(current), true);
});

test('resetState allows a second openLoad after a completed load', async () => {
  let calls = 0;
  const item = sampleItem('a.js');
  const cwd = tempDir('reslop-ui-');
  const session = new Session({
    cwd,
    stdout: uiSink(),
    color: false,
    startPane: 'files',
    repo: {
      load: async () => {
        calls += 1;
        return { top: cwd, items: [item] };
      },
    },
  });
  session.uiOpen = true;
  await session.openLoad();
  assert.equal(calls, 1);
  assert.equal(session.items.length, 1);
  session.resetState();
  session.uiOpen = true;
  await session.openLoad();
  assert.equal(calls, 2);
  assert.equal(session.items.length, 1);
  assert.equal(session.items[0].file.newPath, 'a.js');
});

test('openLoad shares one in-flight promise without reset', async () => {
  let finish = null;
  const gate = new Promise((resolve) => {
    finish = resolve;
  });
  let calls = 0;
  const item = sampleItem('a.js');
  const cwd = tempDir('reslop-ui-');
  const session = new Session({
    cwd,
    stdout: uiSink(),
    color: false,
    repo: {
      load: async () => {
        calls += 1;
        await gate;
        return { top: cwd, items: [item] };
      },
    },
  });
  session.uiOpen = true;
  const first = session.openLoad();
  const second = session.openLoad();
  assert.equal(first, second);
  finish();
  await first;
  await second;
  assert.equal(calls, 1);
});

test('reset rejects a late snapshot that ignores abort', async () => {
  let finishA = null;
  const gateA = new Promise((resolve) => {
    finishA = resolve;
  });
  let calls = 0;
  const oldItem = sampleItem('old.js');
  const newItem = sampleItem('new.js');
  const cwd = tempDir('reslop-ui-');
  const session = new Session({
    cwd,
    stdout: uiSink(),
    color: false,
    repo: {
      load: async () => {
        calls += 1;
        if (calls === 1) {
          await gateA;
          return { top: cwd, items: [oldItem] };
        }
        return { top: cwd, items: [newItem] };
      },
    },
  });
  session.uiOpen = true;
  const first = session.openLoad();
  session.resetState();
  session.uiOpen = true;
  await session.openLoad();
  session.status = 'kept';
  finishA();
  await first;
  assert.equal(session.items[0].file.newPath, 'new.js');
  assert.equal(session.status, 'kept');
});

test('reset ignores extras from a previous load', async () => {
  const gitItem = sampleItem('a.js');
  const extraItem = sampleItem('package.json');
  extraItem.dep = { change: { name: 'lodash', section: 'dependencies' } };
  const newItem = sampleItem('new.js');
  let extrasResolve = null;
  const extras = new Promise((resolve) => {
    extrasResolve = resolve;
  });
  let extrasStarted = false;
  let calls = 0;
  const cwd = tempDir('reslop-ui-');
  const session = new Session({
    cwd,
    stdout: uiSink(),
    color: false,
    audit: true,
    repo: {
      load: async () => {
        calls += 1;
        if (calls === 1) {
          return {
            top: cwd,
            items: [gitItem],
            parsed: [gitItem],
            pending: true,
          };
        }
        return { top: cwd, items: [newItem], pending: false };
      },
      loadExtras: async () => {
        extrasStarted = true;
        await extras;
        return {
          top: cwd,
          items: [gitItem, extraItem],
          pending: false,
        };
      },
    },
  });
  session.uiOpen = true;
  const pending = session.openLoad();
  await new Promise((resolve, reject) => {
    const tick = (left) => {
      if (extrasStarted) return void resolve();
      if (left <= 0) return void reject(new Error('extras did not start'));
      setImmediate(() => tick(left - 1));
    };
    tick(50);
  });
  session.resetState();
  session.uiOpen = true;
  await session.openLoad();
  session.progress.start('loading');
  extrasResolve();
  await pending;
  assert.equal(session.items.length, 1);
  assert.equal(session.items[0].file.newPath, 'new.js');
  assert.equal(session.progress.active.size, 1);
  assert.equal(session.busy, '');
});

test('close while loading ignores the late snapshot', async () => {
  let finish = null;
  const gate = new Promise((resolve) => {
    finish = resolve;
  });
  const item = sampleItem('late.js');
  const cwd = tempDir('reslop-ui-');
  const session = new Session({
    cwd,
    stdout: uiSink(),
    color: false,
    repo: {
      load: async () => {
        await gate;
        return { top: cwd, items: [item] };
      },
    },
  });
  session.uiOpen = true;
  const pending = session.openLoad();
  session.done = true;
  session.loader.abort();
  finish();
  await pending;
  assert.equal(session.items.length, 0);
});

test('opening an empty worktree stays in the files pane', async () => {
  const session = emptySession({ startPane: 'diff' });
  session.uiOpen = true;
  await session.openLoad();
  assert.equal(session.done, false);
  assert.equal(session.emptyReview, false);
  assert.equal(session.pane, 'files');
  assert.equal(session.status, '');
  assert.equal(session.busy, '');
});

test('an empty worktree reload stays open with its done status', async () => {
  const session = emptySession();
  session.uiOpen = true;
  await new Promise((resolve) => {
    session.refreshFromRepo({ doneStatus: 'reloaded', afterLoad: resolve });
  });
  assert.equal(session.done, false);
  assert.equal(session.emptyReview, false);
  assert.equal(session.status, 'reloaded');
  assert.equal(session.busy, '');
});

test('opening an empty commit review finishes without an error', async () => {
  const session = emptySession({ rev: 'abc1234' });
  session.uiOpen = true;
  await session.openLoad();
  assert.equal(session.done, true);
  assert.equal(session.emptyReview, true);
  assert.equal(session.exitCode, 0);
  assert.equal(session.status, 'nothing to review');
  assert.equal(session.busy, '');
});

test('async reload can keep an empty branch review open', async () => {
  const session = emptySession();
  session.uiOpen = true;
  session.scroll = 8;
  session.selection = { start: { x: 1, y: 1 }, end: { x: 2, y: 1 } };
  await new Promise((resolve) => {
    session.refreshFromRepo({
      keepEmpty: true,
      doneStatus: 'checked out',
      afterLoad: resolve,
    });
  });
  assert.equal(session.done, false);
  assert.equal(session.status, 'checked out');
  assert.equal(session.scroll, 0);
  assert.equal(session.selection, null);
  assert.equal(session.busy, '');
});

test('refresh is tracked until data and its callback apply', async () => {
  const session = emptySession();
  let afterLoad = false;
  const result = session.refreshFromRepo({
    keepEmpty: true,
    afterLoad: () => {
      afterLoad = true;
    },
  });
  assert.equal(result, undefined);
  assert.equal(afterLoad, false);
  await session.ops.idle();
  assert.equal(afterLoad, true);
  assert.equal(session.didLoad, true);
  assert.equal(session.done, false);
  assert.equal(session.busy, '');
});

test('deferred extras keep an empty branch review open', async () => {
  const session = emptySession();
  let finishExtras = null;
  const extras = new Promise((resolve) => {
    finishExtras = resolve;
  });
  let startExtras = null;
  const started = new Promise((resolve) => {
    startExtras = resolve;
  });
  session.repo.load = async () => ({
    top: session.cwd,
    items: [],
    pending: true,
  });
  session.repo.loadExtras = async () => {
    startExtras();
    return extras;
  };
  session.uiOpen = true;
  session.refreshFromRepo({ keepEmpty: true });
  await started;
  assert.equal(session.done, false);
  assert.equal(session.busy, 'checking npm');
  assert.equal(session.pendingExtras, true);
  finishExtras({ top: session.cwd, items: [], pending: false });
  await new Promise((resolve) => {
    setImmediate(resolve);
  });
  assert.equal(session.done, false);
  assert.equal(session.busy, '');
  assert.equal(session.pendingExtras, false);
});

test('a failed reload keeps the session, a failed open ends it', async () => {
  const { session, repo } = await openSession([sampleItem('a.js')]);
  session.uiOpen = true;
  const failWith = (message) => async () => {
    throw new Error(message);
  };
  repo.load = failWith('index busy');
  session.lifecycle.onReload();
  assert.ok(await waitUntil(() => session.status === 'index busy'));
  assert.equal(session.done, false);
  assert.equal(session.loadError, null);
  assert.equal(session.items.length, 1);
  assert.equal(session.busy, '');
  session.loader.reset();
  repo.load = failWith('not a git repository');
  await assert.rejects(session.load(), /not a git repository/);
  assert.equal(session.done, true);
});

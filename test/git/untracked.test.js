'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { load } = require('../../lib/git/git.js');
const { diffCounts } = require('../../lib/git/worktree.js');
const { stripAnsi } = require('../../lib/term/ansi.js');
const helpers = require('../helpers.js');
const { makeRepo, sessionFor, press, stopSession } = helpers;

for (const linked of [false, true]) {
  test(`untracked navigation works (linked: ${linked})`, async () => {
    const repo = makeRepo();
    let session = null;
    try {
      repo.write('tracked.rs', 'old\n');
      repo.git(['add', '.']);
      repo.git(['commit', '-m', 'base']);
      const top = linked ? path.join(repo.dir, 'linked tree') : repo.dir;
      if (linked) repo.git(['worktree', 'add', '-b', 'review', top]);
      const prefix = linked ? 'linked tree/' : '';
      repo.write(`${prefix}tracked.rs`, 'changed\n');
      repo.write(`${prefix}new file.rs`, 'fn first() {}\r\nfn second() {}\r\n');
      repo.write(`${prefix}новый.rs`, 'fn unicode() {}\n');
      const loaded = await load(top);
      const untracked = loaded.items.filter(
        (item) => item.origin === 'untracked',
      );
      assert.equal(untracked.length, 2);
      const added = untracked.find(
        (item) => item.file.newPath === 'new file.rs',
      );
      assert.ok(added);
      assert.deepEqual(
        added.hunk.lines.map((line) => line.text),
        ['fn first() {}', 'fn second() {}'],
      );
      session = await sessionFor(top);
      session.dispatch('files');
      const list = session.fileList();
      session.fileCursor = list.findIndex(
        (entry) => entry.path === 'new file.rs',
      );
      press(session, 'enter');
      await session.ops.idle();
      assert.equal(session.current().file.newPath, 'new file.rs');
      session.draw();
      let body = stripAnsi(session.lastFrame.rows.join('\n'));
      assert.match(body, /fn first\(\)/);
      assert.ok(!body.includes('\r'));
      press(session, 'right');
      press(session, 'left');
      assert.equal(session.current().file.newPath, 'new file.rs');
      session.dispatch('files');
      session.dispatch('file');
      await session.ops.idle();
      session.fileCursor = session
        .fileList()
        .findIndex((entry) => entry.path === 'new file.rs');
      press(session, 'enter');
      await session.ops.idle();
      assert.equal(session.pane, 'unit');
      session.draw();
      body = stripAnsi(session.lastFrame.rows.join('\n'));
      assert.match(body, /fn second\(\)/);
      assert.ok(!body.includes('\r'));
      assert.equal(
        repo.read(`${prefix}new file.rs`),
        'fn first() {}\r\nfn second() {}\r\n',
      );
    } finally {
      if (session) stopSession(session);
      repo.cleanup();
    }
  });
}

test('an unreadable untracked file does not stop the load', async (t) => {
  const repo = makeRepo();
  try {
    repo.write('open.txt', 'one\n');
    repo.write('locked.txt', 'two\n');
    const { readFile } = fs.promises;
    t.mock.method(fs.promises, 'readFile', async (file, ...rest) => {
      if (path.basename(`${file}`) !== 'locked.txt') {
        return readFile(file, ...rest);
      }
      throw Object.assign(new Error('denied'), { code: 'EACCES' });
    });
    const { items } = await load(repo.dir, [], { deferExtras: false });
    const found = items.map((item) => [item.file.newPath, item.file.isBinary]);
    assert.deepEqual(found, [
      ['locked.txt', true],
      ['open.txt', false],
    ]);
  } finally {
    repo.cleanup();
  }
});

test('a big untracked file is binary and is not read', async (t) => {
  const repo = makeRepo();
  try {
    repo.write('big.log', 'line\n'.repeat(200001));
    repo.write('small.txt', 'one\n');
    const { readFile } = fs.promises;
    const read = t.mock.method(fs.promises, 'readFile', readFile);
    const { items } = await load(repo.dir, [], { deferExtras: false });
    const found = items.map((item) => [item.file.newPath, item.file.isBinary]);
    assert.deepEqual(found, [
      ['big.log', true],
      ['small.txt', false],
    ]);
    const names = read.mock.calls.map((call) => `${call.arguments[0]}`);
    assert.ok(!names.some((name) => path.basename(name) === 'big.log'));
    const counts = await diffCounts(repo.dir);
    assert.equal(counts.unstagedAdded, 1);
  } finally {
    repo.cleanup();
  }
});

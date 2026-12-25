'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');

const { Editor, lineKey } = require('../../lib/input/editor.js');
const clipboard = require('../../lib/term/select.js');
const { Composer } = require('../../lib/session/compose.js');

const EDIT_KINDS = [
  'blockTask',
  'code',
  'file',
  'tasks',
  'commit',
  'branch',
  'npm',
  'package',
  'worktree',
];

const composeOf = (kind) => {
  const ui = {
    lastSize: { width: 40, height: 24 },
    commits: { commitView: 'brief' },
    nav: { unitLine: 0 },
  };
  const composer = new Composer(ui);
  ui.composer = composer;
  composer.composeKind = kind;
  composer.editor = new Editor('ab');
  composer.editor.place(1);
  return composer;
};

test('insert and backspace at cursor', () => {
  const editor = new Editor();
  editor.insert('ab');
  assert.equal(editor.text, 'ab');
  assert.equal(editor.cursor, 2);
  editor.move(-1);
  editor.insert('X');
  assert.equal(editor.text, 'aXb');
  editor.backspace();
  assert.equal(editor.text, 'ab');
  assert.equal(editor.cursor, 1);
});

test('ctrl-a selects all text in a line editor', () => {
  const editor = new Editor('hello');
  editor.place(2);
  const ui = { status: '', stdout: {} };
  assert.equal(lineKey(editor, 'ctrl-a', ui, true), 'caret');
  assert.equal(editor.selectedText(), 'hello');
});

test('undo and redo restore text and cursor', () => {
  const editor = new Editor('hi');
  editor.insert('!');
  assert.equal(editor.text, 'hi!');
  editor.undoEdit();
  assert.equal(editor.text, 'hi');
  assert.equal(editor.cursor, 2);
  editor.redoEdit();
  assert.equal(editor.text, 'hi!');
});

test('ctrl-enter and shift-enter insert a newline in input boxes', () => {
  const editor = new Editor('ab');
  editor.place(1);
  const ui = { status: '', stdout: {} };
  assert.equal(lineKey(editor, 'ctrl-enter', ui, true), 'text');
  assert.equal(editor.text, 'a\nb');
  assert.equal(lineKey(editor, 'shift-enter', ui, true), 'text');
  assert.equal(editor.text, 'a\n\nb');
  assert.equal(lineKey(editor, 'ctrl-shift-enter', ui, true), 'text');
  assert.equal(editor.text, 'a\n\n\nb');
});

test('ctrl-enter and shift-enter insert a newline in every editor', () => {
  const chords = ['ctrl-enter', 'shift-enter', 'ctrl-shift-enter', 'alt-enter'];
  for (const kind of EDIT_KINDS) {
    for (const key of chords) {
      const composer = composeOf(kind);
      composer.handleKey(key);
      assert.equal(composer.editor.text, 'a\nb', `${kind} ${key}`);
      assert.equal(composer.composeKind, kind);
    }
  }
});

test('enter inserts a newline at the task cursor and keeps editing', () => {
  const composer = composeOf('tasks');
  const editor = composer.editor;
  composer.handleKey('enter');
  composer.handleKey('enter');
  assert.equal(composer.editor, editor);
  assert.equal(composer.composeKind, 'tasks');
  assert.equal(composer.editor.text, 'a\n\nb');
  assert.equal(composer.editor.cursor, 3);
});

test('newline and line movement', () => {
  const editor = new Editor('ab');
  editor.home();
  editor.end();
  assert.equal(editor.cursor, 2);
  editor.insert('\n');
  editor.insert('cd');
  assert.equal(editor.text, 'ab\ncd');
  editor.moveLine(-1);
  assert.equal(editor.linePos().line, 0);
  editor.moveLine(1);
  assert.equal(editor.linePos().line, 1);
});

test('moveLine with width follows visual wrap', () => {
  const editor = new Editor('hello world');
  editor.home();
  assert.equal(editor.cursor, 0);
  editor.moveLine(1, 8);
  assert.equal(editor.cursor, 6);
  editor.moveLine(-1, 8);
  assert.equal(editor.cursor, 0);
  editor.end();
  editor.moveLine(-1, 8);
  assert.equal(editor.cursor, 5);
  editor.moveLine(1, 8);
  assert.equal(editor.cursor, 11);
  editor.moveLine(-20, 8);
  assert.equal(editor.cursor, 5);
});

test('reveal keeps the cursor column on screen', () => {
  const editor = new Editor('abcdefghijklmnopqrstuvwxyz');
  editor.reveal(10);
  assert.equal(editor.scrollCol, 17);
  editor.move(-1);
  editor.reveal(10);
  assert.equal(editor.scrollCol, 17);
  editor.home();
  editor.reveal(10);
  assert.equal(editor.scrollCol, 0);
});

test('moveWord jumps by identifier', () => {
  const editor = new Editor('hello world.foo');
  editor.home();
  editor.moveWord(1);
  assert.equal(editor.cursor, 5);
  editor.moveWord(1);
  assert.equal(editor.cursor, 11);
  editor.moveWord(1);
  assert.equal(editor.cursor, 15);
  editor.moveWord(1);
  assert.equal(editor.cursor, 15);
  editor.moveWord(-1);
  assert.equal(editor.cursor, 12);
  editor.moveWord(-1);
  assert.equal(editor.cursor, 6);
  editor.moveWord(-1);
  assert.equal(editor.cursor, 0);
});

test('backspaceWord deletes the previous word', () => {
  const editor = new Editor('hello world');
  editor.backspaceWord();
  assert.equal(editor.text, 'hello ');
  assert.equal(editor.cursor, 6);
  editor.backspaceWord();
  assert.equal(editor.text, '');
  assert.equal(editor.cursor, 0);
});

test('ctrl-delete deletes the next word', () => {
  const editor = new Editor('hello world');
  editor.place(0);
  const ui = { status: '', stdout: {} };
  assert.equal(lineKey(editor, 'ctrl-delete', ui, true), 'text');
  assert.equal(editor.text, ' world');
  assert.equal(editor.cursor, 0);
  lineKey(editor, 'ctrl-delete', ui, true);
  assert.equal(editor.text, '');
});

const FAMILY = '👩\u200d👩\u200d👧';
const ACCENT = 'e\u0301';

test('moves and deletes take whole characters on both sides of a line', () => {
  const parts = ['a', FAMILY, '\n', ACCENT, '\r\n', '\n', '🚀', 'b'];
  const text = parts.join('');
  const editor = new Editor(text);
  const stops = [text.length];
  while (editor.cursor > 0) {
    editor.move(-1);
    stops.unshift(editor.cursor);
  }
  const starts = parts.map((_, i) => parts.slice(0, i).join('').length);
  assert.deepEqual(stops, [...starts, text.length]);
  for (const stop of stops.slice(1)) {
    editor.move(1);
    assert.equal(editor.cursor, stop);
  }
  editor.move(1);
  assert.equal(editor.cursor, text.length);
  for (let i = 0; i < parts.length; i++) {
    const rest = parts.filter((_, index) => index !== i).join('');
    editor.replace(text);
    editor.place(starts[i]);
    editor.delete();
    assert.equal(editor.text, rest);
    assert.equal(editor.cursor, starts[i]);
    editor.replace(text);
    editor.place(starts[i] + parts[i].length);
    editor.backspace();
    assert.equal(editor.text, rest);
    assert.equal(editor.cursor, starts[i]);
  }
});

test('deletes with the caret inside a character keep it on the text', () => {
  const editor = new Editor(`a${FAMILY}`);
  editor.place(3);
  editor.delete();
  assert.equal(editor.text, 'a');
  assert.equal(editor.cursor, 1);
  editor.replace(FAMILY);
  editor.place(2);
  editor.move(-1);
  assert.equal(editor.cursor, 0);
});

test('word moves and deletes cross lines and blank lines', () => {
  const text = `\none ${ACCENT}t\r\n\r\n  \n🚀 two\n`;
  const stops = [4, 8, 21, 22];
  const starts = [18, 5, 1, 0];
  const editor = new Editor(text);
  editor.place(0);
  for (const stop of stops) {
    editor.moveWord(1);
    assert.equal(editor.cursor, stop);
  }
  for (const start of starts) {
    editor.moveWord(-1);
    assert.equal(editor.cursor, start);
  }
  editor.place(8);
  editor.deleteWord();
  assert.equal(editor.text, `\none ${ACCENT}t\n`);
  editor.place(editor.text.length);
  editor.backspaceWord();
  assert.equal(editor.text, '\none ');
  editor.backspaceWord();
  assert.equal(editor.text, '\n');
  editor.backspaceWord();
  assert.equal(editor.text, '');
});

test('ctrl-home matches home in a one-line field', () => {
  const editor = new Editor('hello');
  editor.place(3);
  const ui = { status: '', stdout: {} };
  lineKey(editor, 'ctrl-home', ui, true);
  assert.equal(editor.cursor, 0);
  lineKey(editor, 'ctrl-end', ui, true);
  assert.equal(editor.cursor, 5);
  lineKey(editor, 'ctrl-shift-home', ui, true);
  assert.equal(editor.selectedText(), 'hello');
});

test('a menu filter ignores ctrl-home', () => {
  const editor = new Editor('hello');
  editor.place(3);
  const ui = { status: '', stdout: {} };
  assert.equal(lineKey(editor, 'ctrl-home', ui, false), null);
  assert.equal(editor.cursor, 3);
});

test('ctrl-home and ctrl-end move across a multi-line box', () => {
  const editor = new Editor('one\ntwo');
  editor.place(5);
  const ui = { status: '', stdout: {} };
  lineKey(editor, 'ctrl-home', ui, true, true);
  assert.equal(editor.cursor, 0);
  editor.place(5);
  lineKey(editor, 'ctrl-shift-end', ui, true, true);
  assert.equal(editor.cursor, editor.text.length);
  assert.equal(editor.anchor, 5);
  assert.equal(editor.selectedText(), 'wo');
});

test('copy takes the character under the caret after shift-right', () => {
  const editor = new Editor('hello world');
  editor.place(0);
  editor.move(3, true);
  assert.equal(editor.selectedText(), 'hel');
  assert.equal(editor.copiedText(), 'hell');
  editor.move(-1, true);
  assert.equal(editor.copiedText(), 'hel');
  editor.end();
  editor.move(-2, true);
  assert.equal(editor.copiedText(), 'ld');
  editor.place(0);
  editor.move(11, true);
  assert.equal(editor.copiedText(), 'hello world');
});

test('wordSpan takes the run around an offset, lineSpan the line', () => {
  const editor = new Editor('foo_bar, baz  qux\nnext line');
  assert.deepEqual(editor.wordSpan(0), { lo: 0, hi: 7 });
  assert.deepEqual(editor.wordSpan(7), { lo: 7, hi: 8 });
  assert.deepEqual(editor.wordSpan(9), { lo: 9, hi: 12 });
  assert.deepEqual(editor.wordSpan(12), { lo: 12, hi: 14 });
  assert.deepEqual(editor.wordSpan(17), { lo: 17, hi: 18 });
  assert.deepEqual(editor.wordSpan(19), { lo: 18, hi: 22 });
  assert.deepEqual(editor.wordSpan(26), { lo: 23, hi: 27 });
  assert.deepEqual(new Editor('').wordSpan(0), { lo: 0, hi: 0 });
  assert.deepEqual(editor.lineSpan(3), { lo: 0, hi: 17 });
  assert.deepEqual(editor.lineSpan(17), { lo: 0, hi: 17 });
  assert.deepEqual(editor.lineSpan(18), { lo: 18, hi: 27 });
  assert.deepEqual(new Editor('\nab').lineSpan(0), { lo: 0, hi: 0 });
  editor.selectSpan(editor.wordSpan(9));
  assert.equal(editor.selectedText(), 'baz');
  assert.equal(editor.copiedText(), 'baz');
  editor.selectSpan({ lo: 2, hi: 2 });
  assert.equal(editor.hasSelect(), false);
});

test('a mouse selection copies exactly what it selects', () => {
  const editor = new Editor('hello world');
  editor.place(0);
  editor.anchor = 0;
  editor.cursor = 5;
  assert.equal(editor.copiedText(), 'hello');
  editor.move(2, true);
  assert.equal(editor.copiedText(), 'hello w');
});

test('cut removes what copy takes', (t) => {
  const editor = new Editor('hello world');
  editor.place(0);
  editor.move(5, true);
  const ui = { status: '', stdout: {} };
  const copy = t.mock.method(clipboard, 'copyText', () => true);
  lineKey(editor, 'ctrl-x', ui, true);
  assert.equal(copy.mock.calls[0].arguments[0], 'hello ');
  assert.equal(editor.text, 'world');
});

test('ctrl-home and ctrl-end reach the text in a multi-line editor', () => {
  const composer = composeOf('file');
  composer.editor = new Editor('one\ntwo\nthree');
  composer.editor.place(5);
  composer.templateFocus = true;
  composer.handleKey('ctrl-home');
  assert.equal(composer.templateFocus, false);
  assert.equal(composer.editor.cursor, 0);
  composer.handleKey('ctrl-end');
  assert.equal(composer.editor.cursor, composer.editor.text.length);
  composer.editor.place(5);
  composer.handleKey('ctrl-shift-end');
  assert.equal(composer.editor.anchor, 5);
  assert.equal(composer.editor.cursor, composer.editor.text.length);
});

test('ctrl-home stays on the line of a one-line field', () => {
  const composer = composeOf('branch');
  composer.editor = new Editor('one\ntwo');
  composer.editor.place(6);
  composer.handleKey('ctrl-home');
  assert.equal(composer.editor.cursor, 4);
  composer.handleKey('ctrl-shift-end');
  assert.equal(composer.editor.cursor, 7);
  assert.equal(composer.editor.selectedText(), 'two');
  composer.handleKey('shift-pageUp');
  assert.equal(composer.editor.cursor, 7);
  assert.equal(composer.editor.selectedText(), 'two');
});

test('shift-pageUp selects a screen in a multi-line editor', () => {
  const composer = composeOf('code');
  const lines = [];
  for (let i = 0; i < 30; i++) lines.push('line');
  composer.editor = new Editor(lines.join('\n'));
  composer.editor.place(composer.editor.text.length);
  composer.ui.lastFrame = { bodyH: 10 };
  composer.handleKey('shift-pageUp');
  assert.equal(composer.editor.linePos().line, 19);
  assert.ok(composer.editor.anchor > composer.editor.cursor);
  composer.handleKey('pageDown');
  assert.equal(composer.editor.anchor, null);
  assert.equal(composer.editor.linePos().line, 29);
});

test('shift movement selects and edits replace the span', () => {
  const editor = new Editor('hello');
  editor.move(-2, true);
  assert.equal(editor.selectedText(), 'lo');
  editor.move(-1);
  assert.equal(editor.cursor, 3);
  assert.equal(editor.anchor, null);
  editor.move(2, true);
  editor.backspace();
  assert.equal(editor.text, 'hel');
  editor.undoEdit();
  assert.equal(editor.text, 'hello');
  assert.equal(editor.selectedText(), 'lo');
  editor.insert('X');
  assert.equal(editor.text, 'helX');
  assert.equal(editor.anchor, null);
  editor.end();
  editor.home(true);
  assert.equal(editor.selectedText(), 'helX');
  editor.place(1);
  assert.equal(editor.cursor, 1);
  assert.equal(editor.anchor, null);
  editor.home(true);
  editor.home();
  assert.equal(editor.cursor, 0);
  assert.equal(editor.anchor, null);
});

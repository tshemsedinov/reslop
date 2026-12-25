'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');

const ansi = require('../../lib/term/ansi.js');
const { visibleWidth, codeFg, CODE_FG, THEME, PALETTES, fg } = ansi;
const { trimVisible } = ansi;
const { setTheme, themeName, clipAnsi, stripAnsi, RESET } = ansi;
const { foregroundOn, bg } = ansi;

test('a grey level uses the same value on every channel', () => {
  assert.equal(fg(0xff), fg([0xff, 0xff, 0xff]));
  assert.equal(bg(0), bg([0, 0, 0]));
});

test('eye logo is one column, matching terminal wcwidth', () => {
  assert.equal(visibleWidth('👁️'), 1);
  assert.equal(visibleWidth('👁'), 1);
});

test('wide East Asian and wide emoji are two columns', () => {
  assert.equal(visibleWidth('中'), 2);
  assert.equal(visibleWidth('💠'), 2);
});

test('codeFg ignores non-string and prototype names', () => {
  assert.deepEqual(codeFg(null), CODE_FG.plain);
  assert.deepEqual(codeFg({}), CODE_FG.plain);
  assert.deepEqual(codeFg(Object.prototype.toString), CODE_FG.plain);
  assert.deepEqual(codeFg('constructor'), CODE_FG.plain);
  assert.deepEqual(codeFg('toString'), CODE_FG.plain);
  assert.deepEqual(codeFg('storage'), CODE_FG.storage);
});

test('light and dark palettes define the same colors', () => {
  const { dark, light } = PALETTES;
  assert.deepEqual(Object.keys(light.ui).sort(), Object.keys(dark.ui).sort());
  const codeKeys = Object.keys(dark.code).sort();
  assert.deepEqual(Object.keys(light.code).sort(), codeKeys);
  assert.equal(light.logCols.length, dark.logCols.length);
});

test('setTheme swaps colors in place and rejects unknown names', () => {
  const theme = THEME;
  const held = THEME.ctxBg;
  try {
    setTheme('light');
    assert.equal(themeName(), 'light');
    assert.equal(THEME, theme);
    assert.equal(THEME.ctxBg, held);
    assert.deepEqual(THEME.ctxBg, PALETTES.light.ui.ctxBg);
    assert.deepEqual(codeFg('logCol1'), PALETTES.light.logCols[1]);
    assert.throws(() => setTheme('blue'), /unknown theme blue/);
    setTheme('dark');
    assert.deepEqual(THEME.ctxBg, PALETTES.dark.ui.ctxBg);
    assert.deepEqual(CODE_FG.plain, PALETTES.dark.code.plain);
  } finally {
    setTheme('dark');
  }
});

test('trimVisible keeps a fitting string and marks a cut', () => {
  assert.equal(trimVisible('short', 8), 'short');
  const cut = trimVisible('node --test test/dashboard.test.js', 10);
  assert.equal(cut, 'node --te…');
  assert.equal(visibleWidth(trimVisible('node --test', 1)), 1);
  assert.equal(trimVisible('node --test', 1), '…');
});

test('clipAnsi keeps color codes and cuts on visible width', () => {
  const red = '\x1b[31m';
  const text = `${red}Error: boom${RESET}`;
  assert.equal(clipAnsi(text, 40), text);
  const cut = clipAnsi(text, 5);
  assert.ok(cut.startsWith(red));
  assert.equal(stripAnsi(cut), 'Error');
  assert.ok(cut.endsWith(RESET));
});

test('hyperlink is invisible to width and stripAnsi', () => {
  const href = 'https://cursor.com/loginDeepControl?token=abc';
  const linked = ansi.hyperlink(href, 'https://cursor.com/login');
  assert.equal(visibleWidth(linked), visibleWidth('https://cursor.com/login'));
  assert.equal(stripAnsi(linked), 'https://cursor.com/login');
  assert.ok(linked.includes(`]8;;${href}`));
  assert.equal(clipAnsi(linked, 40), linked);
  const ground = foregroundOn(linked, THEME.ctxBg);
  assert.ok(ground.includes(`]8;;${href}`));
});

test('foregroundOn keeps text color and uses the given background', () => {
  const ground = bg(THEME.ctxBg);
  const text = '\x1b[1;31;41mError\x1b[0m plain';
  const out = foregroundOn(text, THEME.ctxBg);
  const fg = `\x1b[1;31mError${RESET}${ground} plain`;
  assert.equal(out, `${ground}${fg}`);
  assert.ok(!out.includes('\x1b[41m'));
  const rgb = '\x1b[38;2;9;8;7;48;2;1;2;3mX';
  const colored = foregroundOn(rgb, THEME.ctxBg);
  assert.ok(colored.includes('\x1b[38;2;9;8;7m'));
  assert.ok(!colored.includes('48;2;1;2;3'));
  assert.ok(colored.includes(ground));
});

test('standalone scripts and joined clusters measure the same way', () => {
  const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
  const clusters = (text) =>
    [...segmenter.segment(text)].map((part) => part.segment);
  const samples = [
    'Застосувати патч',
    ' ▶ lint │ ✔ exit 0 … ⠸ ──',
    'zażółć gęślą jaźń',
    'é ñ',
    'и҃',
    '👨‍👩‍👧 🇺🇦 ✔️',
    '日本語',
  ];
  for (const text of samples) {
    assert.deepEqual(ansi.graphemes(text), clusters(text), text);
  }
  assert.equal(ansi.visibleWidth('Застосувати патч'), 16);
  assert.equal(ansi.visibleWidth(' ▶ lint │ ✔'), 11);
  assert.equal(ansi.visibleWidth('é'), 1);
  assert.equal(ansi.truncateVisible('Застосувати', 5), 'Засто');
  assert.equal(ansi.trimVisible('▶▶▶▶▶▶', 4), '▶▶▶…');
});

test('stampVisible keeps the text and color on both sides of a mark', () => {
  const { stampVisible: stamp } = ansi;
  assert.equal(stamp('abcdef', 2, '#'), 'ab#def');
  assert.equal(stamp('abcdef', 0, '##'), '##cdef');
  assert.equal(stamp('中文ab', 2, '##'), '中##ab');
  const red = '\x1b[31m';
  const stamped = stamp(`${red}abcdef`, 2, '#');
  assert.equal(stripAnsi(stamped), 'ab#def');
  assert.ok(stamped.endsWith(`${red}def`));
});

test('safeRow keeps colors and links and drops other controls', () => {
  const link = ansi.hyperlink('https://example.com', 'site');
  const own = `${ansi.EL}${ansi.paint('a\tb', 1, 2, true, true)}${link}`;
  assert.equal(ansi.safeRow(own), own);
  const hostile = [
    '\x1b[2J',
    '\x1b[1A',
    '\x1b]0;title\x07',
    '\x1b]52;c;cHduZWQ=\x07',
    '\x1b]52;c;cHduZWQ=\x1b\\',
    '\x07\b\r\n\x7f',
  ];
  for (const text of hostile) assert.equal(ansi.safeRow(`a${text}b`), 'ab');
  assert.equal(ansi.safeRow('\x1bcb'), 'cb');
  assert.equal(ansi.safeRow('\x9b2J'), '\ufffd2J');
});

test('showControls marks each control character but a tab', () => {
  const shown = ansi.showControls('a\t\x1b[2J\x00\x7f\x9b');
  assert.equal(shown, 'a\t\u241b[2J\u2400\u2421\ufffd');
});

'use strict';

const actions = require('./actions.js');
const { ACTIONS } = actions;

const CSI_KEYS = {
  A: 'up',
  B: 'down',
  C: 'right',
  D: 'left',
  H: 'home',
  F: 'end',
  Z: 'shift-tab',
};

const SS3_KEYS = {
  ...CSI_KEYS,
  P: 'f1',
  Q: 'f2',
  R: 'f3',
  S: 'f4',
};

const CSI_TILDE = {
  1: 'home',
  2: 'insert',
  3: 'delete',
  4: 'end',
  5: 'pageUp',
  6: 'pageDown',
  7: 'home',
  8: 'end',
  11: 'f1',
  12: 'f2',
  13: 'f3',
  14: 'f4',
  15: 'f5',
  17: 'f6',
  18: 'f7',
  19: 'f8',
  20: 'f9',
  21: 'f10',
  23: 'f11',
  24: 'f12',
};

// Kitty CSI-u and xterm modifyOtherKeys. 13 is Enter, 10 is line feed.
const CSI_U = {
  9: 'tab',
  10: 'enter',
  13: 'enter',
  27: 'escape',
  127: 'backspace',
};

// Kitty reports Ctrl with a letter as CSI-u, a legacy terminal as a byte;
// Ctrl+I reported apart from Tab stays its own key
const CTRL_ALIAS = { h: 'backspace', j: 'ctrl-enter', m: 'enter' };

const CODE_A = 97;
const CODE_Z = 122;
const CTRL_BITS = 4;

const MODIFY_OTHER = '27';

const CSI_MAX = 16;

const PASTE_START = '\x1b[200~';
const PASTE_END = '\x1b[201~';

// Some terminals send Ctrl+Enter as LF; plain Return sends CR.
const LITERAL_KEY = {
  '\x7f': 'backspace',
  '\x08': 'backspace',
  '\t': 'tab',
  '\x03': 'ctrl-c',
  '\r': 'enter',
  '\n': 'ctrl-enter',
};

const MOUSE_WHEEL = {
  64: 'wheelUp',
  65: 'wheelDown',
};

const ARROW_KEYS = ['left', 'right', 'up', 'down'];
const EDGE_KEYS = ['home', 'end'];
const PAGE_KEYS = ['pageUp', 'pageDown'];

// Shift, Alt and Ctrl held during a mouse event
const MOUSE_MODS = 4 | 8 | 16;
const WHEEL_BIT = 64;

const NEED_MORE = { needMore: true };

const NEWLINE_KEYS = [
  'ctrl-enter',
  'shift-enter',
  'ctrl-shift-enter',
  'alt-enter',
];

const ctrlLetter = (code, modText) => {
  const mod = parseInt(modText, 10);
  if (mod - 1 !== CTRL_BITS) return null;
  const point = parseInt(code, 10);
  if (!(point >= CODE_A && point <= CODE_Z)) return null;
  const letter = String.fromCharCode(point);
  return CTRL_ALIAS[letter] ?? `ctrl-${letter}`;
};

const keyAt = (key, end) => ({ event: { type: 'key', key }, end });

// A whole sequence with no meaning here. Its bytes are not keys: read as
// typing, the "u" of Alt+A would unstage a change.
const skipTo = (end) => ({ event: null, end });

const withMods = (base, ctrl, shift) => {
  if (ctrl && shift) return `ctrl-shift-${base}`;
  if (ctrl) return `ctrl-${base}`;
  if (shift) return `shift-${base}`;
  return base;
};

const modifiedKey = (base, modText) => {
  const mod = parseInt(modText, 10);
  const bits = Number.isFinite(mod) ? mod - 1 : 0;
  const ctrl = (bits & 4) !== 0;
  const shift = (bits & 1) !== 0;
  const alt = (bits & 2) !== 0;
  if (base === 'backspace' && ctrl) return 'ctrl-backspace';
  if (base === 'tab' && shift && !ctrl) return 'shift-tab';
  if (base === 'enter') {
    if (ctrl && shift) return 'ctrl-shift-enter';
    if (ctrl) return 'ctrl-enter';
    if (shift) return 'shift-enter';
    if (alt) return 'alt-enter';
    return 'enter';
  }
  const arrow = ARROW_KEYS.includes(base);
  const edge = EDGE_KEYS.includes(base);
  if (arrow || edge) return withMods(base, ctrl, shift);
  const page = PAGE_KEYS.includes(base);
  if (page && shift && !ctrl) return `shift-${base}`;
  if (base === 'delete' && ctrl && !shift) return 'ctrl-delete';
  return base;
};

const isNewlineKey = (key) => NEWLINE_KEYS.includes(key);

const otherModified = (params) => {
  const base = CSI_U[params[2]];
  const mod = params[1] ?? '1';
  if (base) return modifiedKey(base, mod);
  const ctrl = ctrlLetter(params[2], mod);
  if (ctrl) return ctrl;
  const code = Number(params[2]);
  const plain = mod === '1' || mod === '2';
  if (plain && Number.isInteger(code) && code >= 32 && code <= 0x10ffff) {
    return String.fromCodePoint(code);
  }
  return null;
};

const keyFromCsi = (paramsText, final) => {
  const params = paramsText ? paramsText.split(';') : [];
  if (final === '~' && params[0] === MODIFY_OTHER) return otherModified(params);
  let base = CSI_KEYS[final];
  if (final === '~') base = CSI_TILDE[params[0]];
  if (final === 'u') base = CSI_U[params[0]];
  if (!base && final === 'u') return otherModified(['', params[1], params[0]]);
  if (!base) return null;
  if (params.length < 2) return base;
  return modifiedKey(base, params[1]);
};

const parseCsi = (rest, start) => {
  let i = 2;
  while (i < rest.length) {
    const code = rest.charCodeAt(i);
    if (code >= 64 && code <= 126) break;
    i += 1;
  }
  if (i >= rest.length) {
    return rest.length > CSI_MAX ? keyAt('escape', start + 1) : NEED_MORE;
  }
  const key = keyFromCsi(rest.slice(2, i), rest[i]);
  const end = start + i + 1;
  return key ? keyAt(key, end) : skipTo(end);
};

// The text a terminal pastes, between the marks of bracketed paste
const parsePaste = (rest, start) => {
  const from = PASTE_START.length;
  const at = rest.indexOf(PASTE_END, from);
  if (at < 0) return NEED_MORE;
  const text = rest.slice(from, at).replace(/\r\n?/g, '\n');
  const end = start + at + PASTE_END.length;
  return { event: { type: 'paste', text }, end };
};

const mouseKind = (button, press) => {
  // Sideways scrolling is a wheel too, but nothing here scrolls sideways
  if (button & WHEEL_BIT) return MOUSE_WHEEL[button & ~MOUSE_MODS] ?? 'move';
  if (!press) return 'release';
  if ((button & 35) === 35) return 'move';
  return button & 32 ? 'drag' : 'press';
};

const parseMouse = (body, flag) => {
  const parts = body.split(';');
  if (parts.length < 3) return null;
  const button = parseInt(parts[0], 10);
  const x = parseInt(parts[1], 10);
  const y = parseInt(parts[2], 10);
  if (!Number.isFinite(button) || !Number.isFinite(x) || !Number.isFinite(y)) {
    return null;
  }
  const press = flag === 'M';
  const kind = mouseKind(button, press);
  return { type: 'mouse', button, x, y, press, kind, btn: button & 3 };
};

const parseEsc = (text, start) => {
  const rest = text.slice(start);
  if (rest === '\x1b' || rest === '\x1b[') return NEED_MORE;
  if (rest.startsWith('\x1b\r') || rest.startsWith('\x1b\n')) {
    return keyAt('alt-enter', start + 2);
  }
  if (rest.startsWith('\x1b[<')) {
    const endM = rest.search(/[Mm]/);
    if (endM < 0) return NEED_MORE;
    const event = parseMouse(rest.slice(3, endM), rest[endM]);
    const end = start + endM + 1;
    return { event, end };
  }
  if (rest.startsWith(PASTE_START)) return parsePaste(rest, start);
  if (rest.startsWith('\x1b[')) return parseCsi(rest, start);
  if (rest.startsWith('\x1bO')) {
    if (rest.length < 3) return NEED_MORE;
    const key = SS3_KEYS[rest[2]];
    return key ? keyAt(key, start + 3) : skipTo(start + 3);
  }
  return keyAt('escape', start + 1);
};

const decodeChunk = (text, carry = '') => {
  const source = carry + text;
  const events = [];
  let i = 0;
  while (i < source.length) {
    const char = source[i];
    if (char === '\x1b') {
      const parsed = parseEsc(source, i);
      if (parsed.needMore) return { events, carry: source.slice(i) };
      if (parsed.event) events.push(parsed.event);
      i = parsed.end;
      continue;
    }
    const key = LITERAL_KEY[char];
    const code = source.charCodeAt(i);
    if (key) {
      events.push({ type: 'key', key });
      i += 1;
      continue;
    }
    if (code >= 1 && code <= 26) {
      const letter = String.fromCharCode(96 + code);
      events.push({ type: 'key', key: `ctrl-${letter}` });
      i += 1;
      continue;
    }
    const isPair = code >= 0xd800 && code <= 0xdbff && i + 1 < source.length;
    const size = isPair ? 2 : 1;
    events.push({ type: 'key', key: source.slice(i, i + size) });
    i += size;
  }
  return { events, carry: '' };
};

// One character: outside of the basic plane it takes two code units
const isTextKey = (key) => {
  if (!key) return false;
  const point = key.codePointAt(0);
  return point >= 32 && key.length === String.fromCodePoint(point).length;
};

const hitAction = (hits, x) => {
  for (const hit of hits) {
    if (x >= hit.x0 && x < hit.x1) return hit.id;
  }
  return null;
};

module.exports = {
  ACTIONS,
  isNewlineKey,
  decodeChunk,
  isTextKey,
  hitAction,
};

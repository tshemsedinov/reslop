'use strict';

const { resource } = require('../common/utilities.js');

const ASCII_RE = /^[\x20-\x7e]*$/;
// Tabs and printable characters that never join a neighbour into one grapheme
const SOLO_RE = new RegExp(
  '^[\\t\\x20-\\x7e\\u00a0-\\u017f\\u0400-\\u0482\\u048a-\\u04ff' +
    '\\u2010-\\u2027\\u2190-\\u21ff\\u2500-\\u25ff\\u2700-\\u27bf' +
    '\\u2800-\\u28ff]*$',
);

// A list repeats the same few marks on every row and in every frame
const WIDTH_CACHE = new Map();
const WIDTH_KEEP = 4096;

let segmenter = null;

const ESC = String.fromCodePoint(0x1b);
const CSI_RE = `${ESC}\\[[0-9;?]*[ -/]*[@-~]`;
const OSC_RE = `${ESC}\\][^\x07\x1b]*(?:\x07|${ESC}\\\\)`;
const ANSI_RE = new RegExp(`${CSI_RE}|${OSC_RE}`, 'g');
// Colors, links, and "erase to the end of the line": all a row may hold
const ROW_SEQ = new RegExp(
  `^${ESC}(?:\\[[0-9;]*m|\\[K|\\]8;[^\x07\x1b]*${ESC}\\\\)$`,
);
// Every sequence, then any control character left outside of one; not a tab
const CONTROL_RE = new RegExp(
  `${CSI_RE}|${OSC_RE}|[\\x00-\\x08\\x0a-\\x1f\\x7f-\\x9f]`,
  'g',
);
const CONTROL_CHAR = /(?!\t)\p{Cc}/gu;
const CONTROL_PICTURES = 0x2400;
const DELETE_PICTURE = '\u2421';
const NO_PICTURE = '\ufffd';
const RESET = `${ESC}[0m`;
const BOLD = `${ESC}[1m`;
const EL = `${ESC}[K`;
const ST = `${ESC}\\`;

const WIDE_CP = resource(__dirname, 'wide.txt')
  .split(/[\s-]+/)
  .filter(Boolean)
  .map((cp) => parseInt(cp, 16));

let currentTheme = 'dark';

const segments = (text) => {
  segmenter ??= new Intl.Segmenter(undefined, { granularity: 'grapheme' });
  return segmenter.segment(text);
};

const rgbOf = (hex) =>
  [1, 3, 5].map((at) => parseInt(hex.slice(at, at + 2), 16));

const colorsOf = (map) => {
  const colors = {};
  for (const key of Object.keys(map)) colors[key] = rgbOf(map[key]);
  return colors;
};

const paletteOf = ({ ui, code, logCols }) => ({
  ui: colorsOf(ui),
  code: colorsOf(code),
  logCols: logCols.map(rgbOf),
});

const PALETTES = {
  dark: paletteOf(require('./theme-dark.json')),
  light: paletteOf(require('./theme-light.json')),
};
const THEME_NAMES = Object.keys(PALETTES);

const applyColors = (into, from) => {
  for (const key of Object.keys(from)) {
    const source = from[key];
    const target = into[key];
    target[0] = source[0];
    target[1] = source[1];
    target[2] = source[2];
  }
};

const THEME = structuredClone(PALETTES.dark.ui);
const CODE_FG = structuredClone(PALETTES.dark.code);
const LOG_COL_FG = structuredClone(PALETTES.dark.logCols);

const setTheme = (name) => {
  if (!Object.hasOwn(PALETTES, name)) {
    throw new Error(`unknown theme ${name}`);
  }
  const palette = PALETTES[name];
  applyColors(THEME, palette.ui);
  applyColors(CODE_FG, palette.code);
  applyColors(LOG_COL_FG, palette.logCols);
  currentTheme = name;
};

const themeName = () => currentTheme;

const codeFg = (style) => {
  if (typeof style !== 'string') return CODE_FG.plain;
  if (Object.hasOwn(CODE_FG, style)) return CODE_FG[style];
  if (style.startsWith('logCol')) {
    const i = parseInt(style.slice(6), 10);
    return LOG_COL_FG[i % LOG_COL_FG.length];
  }
  return CODE_FG.plain;
};

const channels = (rgb) => {
  if (typeof rgb === 'number') return `${rgb};${rgb};${rgb}`;
  return `${rgb[0]};${rgb[1]};${rgb[2]}`;
};

const fg = (rgb) => `${ESC}[38;2;${channels(rgb)}m`;

const bg = (rgb) => `${ESC}[48;2;${channels(rgb)}m`;

const seq = (fgRgb, bgRgb) => `${fg(fgRgb)}${bg(bgRgb)}`;

const mixRgb = (from, to, part) =>
  from.map((value, i) => Math.round(value + (to[i] - value) * part));

const paint = (text, fgRgb, bgRgb, color, bold) => {
  if (!color || text === '') return text;
  const mark = bold ? BOLD : '';
  return `${mark}${seq(fgRgb, bgRgb)}${text}${RESET}`;
};

const hyperlink = (href, label) => {
  const uri = `${href ?? ''}`.replaceAll(ESC, '').replaceAll('\x07', '');
  const text = `${label ?? ''}`;
  if (!uri || !text) return text;
  return `${ESC}]8;;${uri}${ST}${text}${ESC}]8;;${ST}`;
};

const stripAnsi = (text) => text.replace(ANSI_RE, '');

const rowControl = (part) => {
  if (ROW_SEQ.test(part)) return part;
  return part >= '\x80' ? NO_PICTURE : '';
};

// Reviewed code, file names and logs can hold sequences that clear the
// screen or write the clipboard. The last step before the terminal drops them.
const safeRow = (row) => row.replace(CONTROL_RE, rowControl);

const controlPicture = (char) => {
  if (char < ' ') {
    return String.fromCharCode(CONTROL_PICTURES + char.charCodeAt(0));
  }
  return char === '\x7f' ? DELETE_PICTURE : NO_PICTURE;
};

// Control characters as visible marks of one column each
const showControls = (text) => text.replace(CONTROL_CHAR, controlPicture);

const graphemes = (text) => {
  if (SOLO_RE.test(text)) return text.split('');
  const parts = new Array(text.length);
  let count = 0;
  for (const { segment } of segments(text)) parts[count++] = segment;
  parts.length = count;
  return parts;
};

const isWide = (cp) => {
  let lo = 0;
  let hi = WIDE_CP.length >> 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    const start = WIDE_CP[mid << 1];
    const end = WIDE_CP[(mid << 1) + 1];
    if (cp < start) hi = mid;
    else if (cp > end) lo = mid + 1;
    else return true;
  }
  return false;
};

const graphemeWidth = (char, col) => {
  if (char === '\t') return 8 - (col % 8);
  if (char === '\n' || char === '\r') return 0;
  const cp = char.codePointAt(0);
  if (cp >= 0x20 && cp < 0x7f) return 1;
  if (cp <= 0x1f || cp === 0x7f) return 0;
  if (cp === 0x200d) return 0;
  if (cp >= 0xfe00 && cp <= 0xfe0f) return 0;
  if (isWide(cp)) return 2;
  return 1;
};

const plainText = (text) => (text.includes(ESC) ? stripAnsi(text) : text);

const partsWidth = (parts) => {
  let width = 0;
  for (let i = 0; i < parts.length; i++) {
    width += graphemeWidth(parts[i], width);
  }
  return width;
};

const visibleWidth = (text) => {
  const plain = plainText(text);
  if (ASCII_RE.test(plain)) return plain.length;
  if (SOLO_RE.test(plain)) return partsWidth(plain);
  const known = WIDTH_CACHE.get(plain);
  if (known !== undefined) return known;
  const width = partsWidth(graphemes(plain));
  if (WIDTH_CACHE.size >= WIDTH_KEEP) WIDTH_CACHE.clear();
  WIDTH_CACHE.set(plain, width);
  return width;
};

const truncateVisible = (text, width, mark = '') => {
  if (width <= 0) return '';
  const plain = plainText(text);
  if (visibleWidth(plain) <= width) return text;
  const markW = mark ? visibleWidth(mark) : 0;
  const fits = markW > 0 && markW <= width;
  const limit = fits ? width - markW : width;
  let out = '';
  if (ASCII_RE.test(plain)) {
    out = plain.slice(0, limit);
  } else {
    let used = 0;
    for (const char of graphemes(plain)) {
      const width = graphemeWidth(char, used);
      if (used + width > limit) break;
      out += char;
      used += width;
    }
  }
  return fits ? `${out}${mark}` : out;
};

const trimVisible = (text, width) => truncateVisible(text, width, '…');

const csiLength = (text, index) => {
  if (text[index] !== ESC || text[index + 1] !== '[') return 0;
  let at = index + 2;
  while (at < text.length) {
    const code = text.charCodeAt(at);
    at += 1;
    if (code >= 64 && code <= 126) return at - index;
  }
  return 0;
};

const oscLength = (text, index) => {
  if (text[index] !== ESC || text[index + 1] !== ']') return 0;
  let at = index + 2;
  while (at < text.length) {
    if (text[at] === '\x07') return at + 1 - index;
    if (text[at] === ESC && text[at + 1] === '\\') return at + 2 - index;
    at += 1;
  }
  return 0;
};

const ansiLength = (text, index) => {
  const csi = csiLength(text, index);
  return csi || oscLength(text, index);
};

const firstGrapheme = (text) => {
  const next = segments(text)[Symbol.iterator]().next();
  if (next.done || !next.value) return '';
  return next.value.segment;
};

const graphemeAt = (text, index) => {
  const code = text.charCodeAt(index);
  const plain = code >= 0x20 && code < 0x7f;
  if (plain && !(text.charCodeAt(index + 1) >= 0x300)) return text[index];
  return firstGrapheme(text.slice(index));
};

const takeVisible = (text, width) => {
  const raw = `${text ?? ''}`;
  if (width <= 0) return '';
  let used = 0;
  let index = 0;
  let fits = true;
  while (fits && index < raw.length && used < width) {
    const skip = ansiLength(raw, index);
    if (skip) {
      index += skip;
      continue;
    }
    const next = raw.indexOf(ESC, index + 1);
    const run = raw.slice(index, next < 0 ? raw.length : next);
    for (const char of graphemes(run)) {
      const cellWidth = graphemeWidth(char, used);
      fits = used + cellWidth <= width;
      if (!fits) break;
      used += cellWidth;
      index += char.length;
      if (used >= width) break;
    }
  }
  return raw.slice(0, index);
};

const clipAnsi = (text, width) => {
  const raw = `${text ?? ''}`;
  if (width <= 0) return '';
  if (visibleWidth(raw) <= width) return raw;
  let out = takeVisible(raw, width);
  if (stripAnsi(out) !== stripAnsi(raw)) out += RESET;
  return out;
};

const isSgr = (seq) => seq[1] === '[' && seq.endsWith('m');

const dropVisible = (text, skip) => {
  const raw = `${text ?? ''}`;
  if (skip <= 0) return raw;
  let used = 0;
  let index = 0;
  let style = '';
  while (index < raw.length && used < skip) {
    const ansi = ansiLength(raw, index);
    if (ansi) {
      const seq = raw.slice(index, index + ansi);
      if (isSgr(seq)) style = seq;
      index += ansi;
      continue;
    }
    const char = graphemeAt(raw, index);
    if (!char) break;
    const width = graphemeWidth(char, used);
    if (used + width > skip) break;
    used += width;
    index += char.length;
  }
  const rest = raw.slice(index);
  if (!style) return rest;
  return `${style}${rest}`;
};

const stampVisible = (line, x, face) => {
  const raw = `${line ?? ''}`;
  const mark = `${face ?? ''}`;
  const at = Math.max(0, x);
  const left = takeVisible(raw, at);
  const right = dropVisible(raw, at + visibleWidth(mark));
  return `${left}${mark}${right}`;
};

const sgrParams = (seq) => {
  const inner = seq.slice(2, -1);
  if (!inner) return [0];
  return inner.split(';').map((part) => (part === '' ? 0 : Number(part)));
};

const colorSpan = (params, index) => {
  const mode = params[index + 1];
  if (mode === 5) return 2;
  if (mode === 2) return 4;
  return 0;
};

const keepFgParams = (params) => {
  const kept = [];
  for (let i = 0; i < params.length; i++) {
    const code = params[i];
    if (code === 38 || code === 48) {
      const extra = colorSpan(params, i);
      if (code === 38 && extra) {
        kept.push(code, ...params.slice(i + 1, i + 1 + extra));
      }
      i += extra;
      continue;
    }
    if (code >= 40 && code <= 49) continue;
    if (code >= 100 && code <= 107) continue;
    if (code === 7 || code === 27) continue;
    kept.push(code);
  }
  return kept;
};

const foregroundOn = (text, bgRgb) => {
  const raw = `${text ?? ''}`;
  const ground = bg(bgRgb);
  let out = '';
  let index = 0;
  while (index < raw.length) {
    if (raw[index] !== ESC) {
      const next = raw.indexOf(ESC, index);
      const end = next < 0 ? raw.length : next;
      out += raw.slice(index, end);
      index = end;
      continue;
    }
    const skip = ansiLength(raw, index);
    if (!skip) {
      out += raw[index];
      index += 1;
      continue;
    }
    const seq = raw.slice(index, index + skip);
    index += skip;
    if (!isSgr(seq)) {
      out += seq;
      continue;
    }
    const kept = keepFgParams(sgrParams(seq));
    const reset = kept.includes(0);
    const rest = kept.filter((code) => code !== 0);
    if (reset) out += RESET;
    out += ground;
    if (rest.length) out += `${ESC}[${rest.join(';')}m`;
  }
  return out;
};

module.exports = {
  ESC,
  RESET,
  BOLD,
  EL,
  PALETTES,
  THEME_NAMES,
  THEME,
  CODE_FG,
  setTheme,
  themeName,
  codeFg,
  fg,
  bg,
  seq,
  mixRgb,
  paint,
  hyperlink,
  stripAnsi,
  safeRow,
  showControls,
  graphemes,
  graphemeWidth,
  visibleWidth,
  truncateVisible,
  trimVisible,
  ansiLength,
  graphemeAt,
  clipAnsi,
  isSgr,
  stampVisible,
  sgrParams,
  foregroundOn,
};

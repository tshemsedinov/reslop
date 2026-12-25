'use strict';

const { clamp } = require('../common/utilities.js');
const ansi = require('../term/ansi.js');
const { THEME, CODE_FG, codeFg, paint, visibleWidth, truncateVisible } = ansi;
const { showControls, graphemes, graphemeWidth } = ansi;
const { displayLines, sameHunk, blockWhere } = require('../diff/diff.js');
const highlight = require('../highlight/highlight.js');
const { tokenize, overlayTokens, detectLang } = highlight;
const { itemPath } = require('../common/files.js');
const { wrapPlain } = require('../term/wrap.js');
const primitives = require('./primitives.js');
const { GUTTER_W, fill, splitWidths, paintSplitRule, paneResult } = primitives;
const { lazyRows, sliceVisible } = primitives;

const SIDE_NUMBER = { left: 'oldNo', right: 'newNo' };

const TASK_MARK = '▎';

const EMPTY_SIDE = { type: 'ctx', text: '' };

const lineStyle = (baseFg, baseBg, chBg = baseBg, mark = ' ') => ({
  baseFg,
  baseBg,
  chBg,
  mark,
});

const themeStyle = (name, mark) => {
  const fg = THEME[`${name}LineFg`];
  return lineStyle(fg, THEME[`${name}LineBg`], THEME[`${name}CharBg`], mark);
};

const STYLES = {
  del: themeStyle('del', '-'),
  add: themeStyle('add', '+'),
  warn: themeStyle('del'),
  note: lineStyle(THEME.chromeFg, THEME.noteBg),
  noteSep: lineStyle(THEME.mutedFg, THEME.chromeBg),
  ctx: lineStyle(THEME.ctxFg, THEME.ctxBg),
};

const STAGED_STYLES = {
  ...STYLES,
  del: themeStyle('stagedDel', '-'),
  add: themeStyle('stagedAdd', '+'),
  warn: themeStyle('stagedDel'),
};

const numberCols = (digits) => (digits > 0 ? digits + 1 : 0);

const paintNumberFill = (width, color, digits, split) => {
  const half = (lineW) => {
    const cols = clamp(lineW, 0, numberCols(digits));
    const rest = Math.max(0, lineW - cols);
    const gutter = fill(cols, THEME.lineNoFg, THEME.lineNoBg, color);
    const code = fill(rest, THEME.ctxFg, THEME.ctxBg, color);
    return gutter + code;
  };
  if (!split) return half(width);
  const { leftW, rightW } = splitWidths(width);
  const rule = paintSplitRule(color);
  return half(leftW) + rule + half(rightW);
};

const gutterWidth = (width, digits = 0) => {
  const want = GUTTER_W + numberCols(digits);
  return Math.min(want, Math.max(0, width));
};

const textWidth = (width, digits = 0) =>
  Math.max(1, width - gutterWidth(width, digits));

const digitsForMax = (max) => {
  const count = Math.max(1, max || 1);
  return Math.max(2, `${count}`.length);
};

const hunkDigits = (hunk) => {
  if (!hunk) return digitsForMax(1);
  const end = (start, count) => {
    if (!start || start < 1) return 0;
    return start + Math.max(count || 1, 1) - 1;
  };
  const oldEnd = end(hunk.oldStart, hunk.oldCount);
  const newEnd = end(hunk.newStart, hunk.newCount);
  return digitsForMax(Math.max(oldEnd, newEnd, 1));
};

const overlayDigits = (view, hunk, fromHunk) => {
  const text = view.codeOverlay && view.codeOverlay.text;
  if (typeof text !== 'string') return fromHunk;
  const count = text ? text.split('\n').length : 1;
  const start = hunk && hunk.newStart > 0 ? hunk.newStart : 1;
  return Math.max(fromHunk, digitsForMax(start + count - 1));
};

const viewDigits = (view) => {
  if (!view || view.lineNumbers !== true) return 0;
  if (view.pane === 'unit') {
    let max = 1;
    for (const line of view.unitLines ?? []) {
      max = Math.max(max, line.newNo || 0);
    }
    return digitsForMax(max);
  }
  const hunk = view.item && view.item.hunk;
  return overlayDigits(view, hunk, hunkDigits(hunk));
};

const activeDigits = (ui) => {
  if (!ui || ui.lineNumbers !== true) return 0;
  if (typeof ui.view !== 'function') return 0;
  return viewDigits(ui.view());
};

// A line of one side has its own number, a line of both its newer one
const lineNumber = (line, side) => {
  if (!line) return 0;
  const field = SIDE_NUMBER[side] ?? (line.type === 'del' ? 'oldNo' : 'newNo');
  return line[field] || 0;
};

const clipPieces = (pieces, skip) => {
  if (skip <= 0) return pieces;
  const out = [];
  let drop = skip;
  for (const piece of pieces) {
    const text = piece.text ?? '';
    const width = visibleWidth(text);
    if (drop >= width) {
      drop -= width;
      continue;
    }
    const shown = drop > 0 ? sliceVisible(text, drop, Infinity) : text;
    drop = 0;
    if (shown) out.push({ ...piece, text: shown });
  }
  return out;
};

// The terminal jumps to its own tab stops and leaves the cells it skips
// unpainted, so a tab is drawn as the spaces its width was counted as
const expandTabs = (pieces) => {
  if (!pieces.some((piece) => piece.text.includes('\t'))) return pieces;
  let col = 0;
  return pieces.map((piece) => {
    let text = '';
    for (const char of graphemes(piece.text)) {
      const width = graphemeWidth(char, col);
      text += char === '\t' ? ' '.repeat(width) : char;
      col += width;
    }
    return { ...piece, text };
  });
};

const paintSpans = (pieces, style, budget, color) => {
  let out = '';
  let used = 0;
  for (const piece of pieces) {
    if (used >= budget) break;
    const text = truncateVisible(piece.text, budget - used);
    const width = visibleWidth(text);
    if (width <= 0) continue;
    const bgRgb = piece.changed ? style.chBg : style.baseBg;
    out += paint(text, codeFg(piece.style), bgRgb, color);
    used += width;
  }
  return out + fill(budget - used, CODE_FG.plain, style.baseBg, color);
};

const paintNumber = (line, digits, side, color) => {
  if (!digits) return '';
  const value = lineNumber(line, side);
  const label = value ? `${value}` : '';
  const text = `${label.padStart(digits, ' ')} `;
  return paint(text, THEME.lineNoFg, THEME.lineNoBg, color);
};

const paintAuditNote = (line, width, color, digits = 0) => {
  const { baseFg, baseBg, mark } = STYLES.note;
  const gutterW = gutterWidth(width, digits);
  const numbers = paintNumber(line, digits, '', color);
  const markW = Math.max(0, gutterW - numberCols(digits));
  const label = `${mark} `.slice(0, markW);
  const budget = Math.max(0, width - gutterW);
  const text = truncateVisible(line.text ?? '', budget);
  let out = numbers + paint(label, baseFg, baseBg, color);
  out += paint(text, baseFg, baseBg, color);
  return out + fill(budget - visibleWidth(text), baseFg, baseBg, color);
};

const paintAuditRule = (width, color, digits = 0) => {
  const { baseFg, baseBg } = STYLES.noteSep;
  const cols = clamp(width, 0, numberCols(digits));
  const gutter = fill(cols, THEME.lineNoFg, THEME.lineNoBg, color);
  const rule = '─'.repeat(Math.max(0, width - cols));
  return gutter + paint(rule, baseFg, baseBg, color);
};

// A task on a line, or on the diff block of a changed line, marks it in
// the gutter; `hunk` is the one the changed lines belong to
const taskMarker = (marks) => {
  if (!marks) return () => '';
  const blocks = new Map();
  const blockState = (hunk, blockId) => {
    const key = `${hunk.oldStart}:${hunk.newStart}:${blockId}`;
    if (!blocks.has(key)) {
      const where = blockWhere(marks.rel, hunk, blockId);
      blocks.set(key, marks.wheres.get(where));
    }
    return blocks.get(key);
  };
  return (line, hunk) => {
    if (!line) return '';
    const changed = line.type === 'add' || line.type === 'del';
    const hasBlock = line.blockId !== null && line.blockId !== undefined;
    if (changed && hunk && hasBlock) {
      const done = blockState(hunk, line.blockId);
      if (done !== undefined) return done ? 'done' : 'open';
    }
    if (line.type === 'del' || !line.newNo) return '';
    let state = '';
    for (const { first, last, done } of marks.ranges) {
      if (line.newNo < first || line.newNo > last) continue;
      if (!done) return 'open';
      state = 'done';
    }
    return state;
  };
};

const paintGutter = (line, style, markW, color) => {
  const label = `${line.mark ?? style.mark} `.slice(0, markW);
  if (!line.task || markW < 2) {
    return paint(label, CODE_FG.punct, style.baseBg, color);
  }
  const fg = line.task === 'open' ? THEME.warnFg : THEME.mutedFg;
  const mark = paint(label[0], CODE_FG.punct, style.baseBg, color);
  return mark + paint(TASK_MARK, fg, style.baseBg, color, line.task === 'open');
};

const paintDiffLine = (line, width, look) => {
  const { color, origin, lang, scrollCol = 0, digits = 0, side = '' } = look;
  if (line.type === 'noteSep') return paintAuditRule(width, color, digits);
  if (line.type === 'note') return paintAuditNote(line, width, color, digits);
  const styles = origin === 'staged' ? STAGED_STYLES : STYLES;
  const style = styles[line.type] ?? styles.ctx;
  const diffSpans = line.spans ?? [{ text: line.text, changed: false }];
  const tokens = tokenize(lang, line.text ?? '');
  const spread = expandTabs(overlayTokens(tokens, diffSpans));
  const pieces = clipPieces(spread, scrollCol);
  const gutterW = gutterWidth(width, digits);
  const numbers = paintNumber(line, digits, side, color);
  const markW = Math.max(0, gutterW - numberCols(digits));
  const gutter = paintGutter(line, style, markW, color);
  const budget = Math.max(0, width - gutterW);
  return numbers + gutter + paintSpans(pieces, style, budget, color);
};

const paintSplitRow = (row, width, look) => {
  const { color, digits } = look;
  const { leftW, rightW } = splitWidths(width);
  const half = (line, halfW, side) => {
    if (!line && !digits) return fill(halfW, THEME.ctxFg, THEME.ctxBg, color);
    return paintDiffLine(line ?? EMPTY_SIDE, halfW, { ...look, side });
  };
  const left = half(row.left, leftW, 'left');
  const right = half(row.right, rightW, 'right');
  return `${left}${paintSplitRule(color)}${right}`;
};

const sourceEmpty = (line) => {
  if (!line) return true;
  if (line.editStart !== undefined) return false;
  return !(line.text ?? '').trim();
};

const rowEmpty = (row, split) => {
  if (!split) return sourceEmpty(row);
  return sourceEmpty(row.left) && sourceEmpty(row.right);
};

const dropLeadingEmpty = (lines, split) => {
  const at = lines.findIndex((row) => !rowEmpty(row, split));
  if (at < 0) return [];
  return at ? lines.slice(at) : lines;
};

// A loaded hunk never changes, so its lines are aligned once per layout
const alignedLines = new WeakMap();

const hunkLines = (hunk, blockId, layout, radius) => {
  let known = alignedLines.get(hunk);
  if (!known) {
    known = new Map();
    alignedLines.set(hunk, known);
  }
  const key = `${blockId}|${layout}|${radius}`;
  let lines = known.get(key);
  if (!lines) {
    const aligned = displayLines(hunk, blockId, layout, radius);
    lines = dropLeadingEmpty(aligned, layout === 'side');
    known.set(key, lines);
  }
  return lines;
};

const bodyLines = (item, layout, overlay) => {
  if (item.file.isBinary) {
    const text = '(binary)';
    return [{ type: 'ctx', text, spans: [{ text, changed: false }] }];
  }
  if (!item.hunk) return [];
  const radius = item.dep ? Number.MAX_SAFE_INTEGER : undefined;
  const { hunk, blockId } = item;
  if (!overlay) return hunkLines(hunk, blockId, layout, radius);
  const lines = displayLines(hunk, blockId, layout, radius, overlay);
  return dropLeadingEmpty(lines, layout === 'side');
};

const cutSpans = (spans, count) => {
  const taken = [];
  const rest = [];
  let left = count;
  for (const span of spans) {
    const text = span.text ?? '';
    if (left <= 0) {
      rest.push(span);
    } else if (text.length <= left) {
      taken.push(span);
      left -= text.length;
    } else {
      const changed = span.changed === true;
      taken.push({ text: text.slice(0, left), changed });
      rest.push({ text: text.slice(left), changed });
      left = 0;
    }
  }
  return { taken, rest };
};

const wrapSoftLine = (line, width, digits = 0) => {
  const rows = wrapPlain(line.text ?? '', textWidth(width, digits));
  const changed = line.wrap === true;
  let used = 0;
  let spans = line.spans ?? [{ text: line.text ?? '', changed }];
  return rows.map((text, index) => {
    const editLast = index === rows.length - 1;
    const cut = cutSpans(spans, text.length);
    spans = cut.rest;
    const nextSpans = cut.taken.length ? cut.taken : [{ text, changed }];
    const next = { ...line, text, spans: nextSpans };
    if (index > 0) {
      next.oldNo = 0;
      next.newNo = 0;
    }
    if (line.editStart !== undefined) {
      next.editStart = line.editStart + used;
      next.editEnd = editLast ? line.editEnd : next.editStart + text.length;
    }
    used += text.length;
    return next;
  });
};

// Before wrapping: a mark takes a column that the control character does not
const shownLine = (line) => {
  const source = line?.text ?? '';
  const text = showControls(source);
  if (text === source) return line;
  const spans = line.spans?.map((span) => ({
    ...span,
    text: showControls(span.text ?? ''),
  }));
  return { ...line, text, spans };
};

const expandSoftRows = (lines, width, split, wrapView, digits) => {
  const { leftW, rightW } = splitWidths(width);
  const partsOf = (source, lineW) => {
    const line = shownLine(source);
    if (!wrapView || !line || line.type === 'noteSep') return [line];
    const fits = visibleWidth(line.text ?? '') <= textWidth(lineW, digits);
    if (fits) return [line];
    return wrapSoftLine(line, lineW, digits);
  };
  if (!split) return lines.flatMap((line) => partsOf(line, width));
  const out = [];
  for (const row of lines) {
    const leftParts = partsOf(row.left, leftW);
    const rightParts = partsOf(row.right, rightW);
    const count = Math.max(leftParts.length, rightParts.length);
    for (let i = 0; i < count; i++) {
      out.push({ left: leftParts[i] ?? null, right: rightParts[i] ?? null });
    }
  }
  return out;
};

// The lines stay the same between repaints, so their rows are kept
let expanded = { lines: null, key: '', rows: [] };

const softRows = (lines, width, split, wrapView, digits) => {
  const key = `${width}|${split}|${wrapView}|${digits}`;
  if (expanded.lines === lines && expanded.key === key) return expanded.rows;
  const rows = expandSoftRows(lines, width, split, wrapView, digits);
  expanded = { lines, key, rows };
  return rows;
};

// Where the edited code sits on screen: its spans and the cursor
const codeHits = (rows, split, code) => {
  const { width, overlay, editing, scrollCol, digits } = code;
  const { leftW, rightW } = splitWidths(width);
  const lineW = split ? rightW : width;
  const x0 = split ? leftW + 1 : 0;
  const textX = x0 + gutterWidth(lineW, digits) + 1;
  const at = overlay ? overlay.cursor : null;
  const hasCursor = at !== null && at !== undefined;
  const editHits = [];
  let cursor = null;
  if (!editing && !hasCursor) return { cursor, editHits };
  for (let row = 0; row < rows.length; row++) {
    const line = split ? rows[row].right : rows[row];
    if (!line || line.editStart === undefined) continue;
    if (editing) {
      editHits.push({
        row,
        x0: x0 + 1,
        textX,
        x1: x0 + lineW + 1,
        scroll: scrollCol,
        start: line.editStart,
        text: line.text ?? '',
        limit: line.editEnd,
        live: true,
      });
    }
    if (cursor || !hasCursor) continue;
    const onPiece = at >= line.editStart && at <= line.editEnd;
    if (!onPiece) continue;
    const take = Math.min(at - line.editStart, line.text.length);
    const col = visibleWidth(line.text.slice(0, take));
    cursor = { x: textX + Math.max(0, col - scrollCol), row };
  }
  return { cursor, editHits };
};

const codeInnerWidth = (width, layout = 'unified', digits = 0) => {
  const lineW = layout === 'side' ? splitWidths(width).rightW : width;
  return textWidth(lineW, digits);
};

const paintBodyDiff = (view, width, color) => {
  const { item, codeOverlay: overlay } = view;
  const layout = view.layout ?? 'unified';
  const lang = detectLang(itemPath(item));
  const splitBody = layout === 'side' && !item.file.isBinary;
  const editing = typeof overlay?.cursor === 'number';
  const scrollCol = (editing ? overlay.scrollCol : 0) ?? 0;
  const raw = bodyLines(item, layout, overlay);
  const digits = viewDigits(view);
  const lines = softRows(raw, width, splitBody, !editing, digits);
  const paintRow = splitBody ? paintSplitRow : paintDiffLine;
  const marker = taskMarker(view.taskMarks);
  const marked = (line) => {
    const task = marker(line, item.hunk);
    return task ? { ...line, task } : line;
  };
  const markRow = (row) => {
    if (!splitBody) return marked(row);
    return { ...row, left: marked(row.left), right: marked(row.right) };
  };
  const look = { color, origin: item.origin, lang, scrollCol, digits };
  const body = lazyRows(lines.length, (index) =>
    paintRow(markRow(lines[index]), width, look),
  );
  const code = { width, overlay, editing, scrollCol, digits };
  const hits = codeHits(lines, splitBody, code);
  return paneResult({ body, splitBody, digits, ...hits });
};

const paintBodyEmpty = (view) => paneResult({ digits: viewDigits(view) });

const paintBodyUnit = (view, width, color) => {
  const { item, codeOverlay: overlay } = view;
  const lang = detectLang(view.reviewPath ?? '');
  const placed = typeof overlay?.cursor === 'number';
  const editing = view.mode === 'compose' && placed;
  const scrollCol = (editing ? overlay.scrollCol : 0) ?? 0;
  const lines = view.unitLines ?? [];
  const digits = viewDigits(view);
  let source = lines;
  if (!editing) source = softRows(lines, width, false, true, digits);
  const marker = taskMarker(view.taskMarks);
  const body = lazyRows(source.length, (index) => {
    const line = source[index];
    const changed = line.type === 'add' || line.type === 'del';
    const outside = changed && !(item && sameHunk(line.item, item));
    const task = marker(line, line.item?.hunk);
    const shown = task ? { ...line, task } : line;
    const row = editing || outside ? { ...shown, mark: ' ' } : shown;
    const { origin } = row;
    const look = { color, origin, lang, scrollCol, digits };
    return paintDiffLine(row, width, look);
  });
  const code = { width, overlay, editing, scrollCol, digits };
  return paneResult({ body, digits, ...codeHits(source, false, code) });
};

module.exports = {
  paintNumberFill,
  activeDigits,
  paintDiffLine,
  codeInnerWidth,
  paintBodyDiff,
  paintBodyEmpty,
  paintBodyUnit,
};

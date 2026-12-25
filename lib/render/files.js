'use strict';

const ansi = require('../term/ansi.js');
const { THEME, paint, visibleWidth, trimVisible, seq, EL, mixRgb } = ansi;
const { isTasksEntry } = require('../common/files.js');
const { baseName, activeHit, spansFor } = require('../common/paths.js');
const { shortAge, formatNumber, size } = require('../common/format.js');
const primitives = require('./primitives.js');
const { fill, MARK_PAD, LIST_EDGE, paintCursorList } = primitives;
const { measureColumns, padColumns, paintPathText } = primitives;
const { paintBodyFill, joinBodies, paneResult, placeHits } = primitives;
const { buttonFill, rowMarker } = primitives;
const { FOLDER, ICON_GAP, entryMark, paintIconLead } = require('./icons.js');

// The files screen: a flat list of the changed files, or the folder tree
// with the files of its selected folder

const FILE_STATUS_FG = {
  unstaged: THEME.delLineFg,
  staged: THEME.addLineFg,
  untracked: THEME.mutedFg,
  partial: THEME.warnFg,
};

const LIST_COL_ALIGN = {
  add: 'start',
  del: 'start',
  status: 'start',
  staged: 'start',
  remaining: 'end',
  date: 'start',
};

const LIST_DATE_GAP = '   ';

const TREE_SHARE = 0.3;
const TREE_INDENT = '  ';
const NAME_MIN = 8;
const COL_GAP = '  ';
const TREE_GAP = ' ';
const IDLE_PICK = 0.5;
const NOTE_LIFT = 0.25;

const FILE_COL_ALIGN = {
  add: 'start',
  del: 'start',
  staged: 'start',
  remaining: 'end',
  size: 'start',
  lines: 'start',
};

const FOLDER_COL_ALIGN = {
  files: 'start',
  size: 'start',
  lines: 'start',
};

const listRowFields = (entry) => {
  const staged = `${entry.staged ?? 0}`;
  const remaining = `${entry.remaining ?? 0}`;
  if (isTasksEntry(entry)) {
    return { add: '', del: '', status: '', staged, remaining, date: '' };
  }
  const add = `+${entry.added ?? 0}`;
  const del = `-${entry.removed ?? 0}`;
  const status = entry.status ?? '';
  return { add, del, status, staged, remaining, date: shortAge(entry.date) };
};

const fileRowFg = (entry, selected) => {
  if (isTasksEntry(entry)) return THEME.buttonHotFg;
  const statusFg = FILE_STATUS_FG[entry.status];
  if (statusFg) return statusFg;
  return selected ? THEME.chromeFg : THEME.mutedFg;
};

const muted = (text) => ({ text, fg: THEME.mutedFg });

const progressCells = (parts) => [
  { text: COL_GAP },
  { text: parts.staged },
  { text: '/' },
  { text: parts.remaining },
];

const changeCells = (parts) => [
  { text: COL_GAP },
  { text: parts.add, fg: THEME.addLineFg },
  { text: COL_GAP },
  { text: parts.del, fg: THEME.delLineFg },
];

const listRowMeta = (parts, cols) => {
  const status = [{ text: COL_GAP }, { text: parts.status }];
  const cells = changeCells(parts).concat(status, progressCells(parts));
  const tail = [{ text: LIST_DATE_GAP }, muted(parts.date)];
  return { cells, tail: cols.date ? tail : [] };
};

const listRowSpans = (entry, path, marks) => {
  const hit = marks.hit && marks.hit.index === marks.index ? marks.hit : null;
  return spansFor(path, entry.path ?? '', marks.query, hit);
};

const filesSplit = (width) => {
  const leftW = Math.max(1, Math.floor(width * TREE_SHARE));
  return { leftW, rightW: Math.max(1, width - leftW) };
};

// The focused panel shows its selection lighter than the other one
const pickBg = (active, panelBg) => {
  if (active) return THEME.checkBg;
  return mixRgb(THEME.checkBg, panelBg, IDLE_PICK);
};

const statFields = (bytes, lines, known) => ({
  size: known ? size(bytes) : '',
  lines: known ? formatNumber(lines) : '',
});

const fileRowFields = (entry) => {
  const staged = `${entry.staged ?? 0}`;
  const remaining = `${entry.remaining ?? 0}`;
  const known = entry.bytes !== undefined;
  const stats = statFields(entry.bytes, entry.lines, known);
  const counts = { staged, remaining, ...stats };
  if (isTasksEntry(entry)) return { add: '', del: '', ...counts };
  const add = `+${entry.added ?? 0}`;
  const del = `-${entry.removed ?? 0}`;
  return { add, del, ...counts };
};

const fileRowMeta = (parts, cols) => {
  const cells = changeCells(parts).concat(progressCells(parts));
  if (cols.size) {
    cells.push(muted(COL_GAP), { text: parts.size, fg: THEME.chromeFg });
  }
  if (cols.lines) cells.push(muted(COL_GAP + parts.lines));
  return { cells, tail: [] };
};

// The search matches the whole path, the row shows the name
const fileRowSpans = (entry, name, marks) => {
  const full = entry.path ?? '';
  const path = baseName(full);
  const skip = full.length - path.length;
  const hit = marks.hit && marks.hit.path === full ? marks.hit : null;
  if (!hit || hit.start < skip) return spansFor(name, path, marks.query, null);
  const start = hit.start - skip;
  const local = { ...hit, path, start, end: hit.end - skip };
  return spansFor(name, path, marks.query, local);
};

// The flat list shows paths and dates, the list beside the folders shows
// names and sizes
const PATH_ROWS = {
  align: LIST_COL_ALIGN,
  fields: listRowFields,
  label: (entry) => entry.path,
  meta: listRowMeta,
  spans: listRowSpans,
  pickedBg: () => THEME.buttonBg,
};

const NAME_ROWS = {
  align: FILE_COL_ALIGN,
  fields: fileRowFields,
  label: (entry) => baseName(entry.path),
  meta: fileRowMeta,
  spans: fileRowSpans,
  pickedBg: (active) => pickBg(active, THEME.ctxBg),
};

const cellsText = (cells) => cells.map((item) => item.text).join('');

const paintFileRow = (entry, kind, cols, marks, look) => {
  const { width, color, selected, active } = look;
  const tasks = isTasksEntry(entry);
  const mark = entryMark(entry);
  const lead = `${MARK_PAD}${mark.text}${ICON_GAP}`;
  const parts = padColumns(kind.fields(entry), cols, kind.align);
  const { cells, tail } = kind.meta(parts, cols);
  const meta = cellsText(cells);
  const end = cellsText(tail);
  const inner = Math.max(1, width - LIST_EDGE);
  const labelW = Math.max(1, inner - visibleWidth(lead + meta + end));
  const label = trimVisible(kind.label(entry), labelW);
  const pad = ' '.repeat(Math.max(0, labelW - visibleWidth(label)));
  const fgRgb = fileRowFg(entry, selected);
  const bgRgb = selected ? kind.pickedBg(active) : THEME.ctxBg;
  const edge = fill(LIST_EDGE, fgRgb, bgRgb, color);
  if (!color) return `${lead}${label}${pad}${meta}${end}${edge}`;
  const spans = marks.query ? kind.spans(entry, label, marks) : [];
  const paintCell = (item) => paint(item.text, item.fg ?? fgRgb, bgRgb, color);
  let out = `${seq(fgRgb, bgRgb)}${EL}`;
  out += paint(MARK_PAD, fgRgb, bgRgb, color, tasks);
  out += paintIconLead(mark, fgRgb, bgRgb, color, tasks);
  out += paintPathText(label, fgRgb, bgRgb, color, tasks, spans);
  out += paint(pad, fgRgb, bgRgb, color, tasks);
  if (tasks) out += paint(meta, fgRgb, bgRgb, color, true);
  else out += cells.map(paintCell).join('');
  return out + tail.map(paintCell).join('') + edge;
};

const paintFileList = (view, width, color, bodyH, headerLines, kind) => {
  const entries = view.files ?? [];
  const cols = measureColumns(entries, kind.fields, kind.align);
  const pane = { width, color, bodyH, headerLines, offset: view.listScroll };
  pane.scroller = 'list';
  const { allFiles = entries } = view;
  const hit = activeHit(view.folders ? allFiles : entries, view.find);
  const query = view.find?.query ?? '';
  const active = view.folderFocus !== true;
  const isMarked = rowMarker(view, active);
  const paintRow = (entry, picked, index) => {
    const selected = isMarked(picked, index, !isTasksEntry(entry));
    const look = { width, color, selected, active };
    return paintFileRow(entry, kind, cols, { query, hit, index }, look);
  };
  return paintCursorList(entries, view.fileCursor ?? 0, pane, paintRow);
};

const paintBodyFiles = (view, width, color, bodyH, headerLines) =>
  paintFileList(view, width, color, bodyH, headerLines, PATH_ROWS);

const folderFields = (row) => ({
  files: `${row.files}`,
  size: row.sized ? size(row.bytes).replaceAll(' ', '') : '',
  lines: row.sized ? formatNumber(row.lines) : '',
});

const folderMeta = (parts, keys) =>
  keys.map((key) => `${TREE_GAP}${parts[key]}`).join('');

// A narrow tree drops the columns from the right before the names get short
const folderKeys = (cols, room) => {
  const keys = Object.keys(FOLDER_COL_ALIGN).filter((key) => cols[key]);
  const widthOf = (list) =>
    list.reduce((sum, key) => sum + TREE_GAP.length + cols[key], 0);
  while (keys.length && room - widthOf(keys) < NAME_MIN) keys.pop();
  return keys;
};

const folderFg = (key, selected) => {
  if (key !== 'size') return THEME.mutedFg;
  return selected ? THEME.buttonHotFg : THEME.chromeFg;
};

// The root names the repository in a grey just off the row background
const rootNote = (row, repo) =>
  row.depth === 0 && repo ? ` ${repo} repository` : '';

const paintFolderRow = (row, width, color, cols, look) => {
  const inner = Math.max(1, width - LIST_EDGE);
  const prefix = MARK_PAD;
  const parts = padColumns(folderFields(row), cols, FOLDER_COL_ALIGN);
  const keys = folderKeys(cols, inner - visibleWidth(prefix));
  const meta = folderMeta(parts, keys);
  const nameW = Math.max(1, inner - visibleWidth(prefix + meta));
  const indent = TREE_INDENT.repeat(row.depth);
  const label = `${indent}${FOLDER}${ICON_GAP}${row.name}`;
  const name = trimVisible(label, nameW);
  const noteW = nameW - visibleWidth(name);
  const note = noteW > 0 ? trimVisible(rootNote(row, look.repo), noteW) : '';
  const pad = ' '.repeat(Math.max(0, noteW - visibleWidth(note)));
  const panelBg = THEME.buttonBg;
  const bgRgb = look.selected ? pickBg(look.active, panelBg) : panelBg;
  const edge = fill(LIST_EDGE, THEME.mutedFg, bgRgb, color);
  if (!color) return `${prefix}${name}${note}${pad}${meta}${edge}`;
  const nameFg = look.selected ? THEME.buttonHotFg : THEME.shaFg;
  let out = `${seq(THEME.mutedFg, bgRgb)}${EL}`;
  out += paint(prefix, THEME.chromeFg, bgRgb, color);
  out += paint(name, nameFg, bgRgb, color, look.selected && look.active);
  const noteFg = mixRgb(bgRgb, THEME.chromeFg, NOTE_LIFT);
  out += paint(note, noteFg, bgRgb, color);
  out += paint(pad, THEME.mutedFg, bgRgb, color);
  for (const key of keys) {
    out += paint(TREE_GAP, THEME.mutedFg, bgRgb, color);
    out += paint(parts[key], folderFg(key, look.selected), bgRgb, color);
  }
  return out + edge;
};

const paintFolderList = (view, width, color, bodyH, headerLines) => {
  const rows = view.folders ?? [];
  const cols = measureColumns(rows, folderFields, FOLDER_COL_ALIGN);
  const cursor = Math.max(0, view.folderCursor ?? 0);
  const pane = {
    width,
    color,
    bodyH,
    headerLines,
    offset: view.folderScroll,
    blank: buttonFill(width, color),
    scroller: 'folders',
  };
  const active = view.folderFocus === true;
  const repo = view.repoName ?? '';
  const paintRow = (row, selected) =>
    paintFolderRow(row, width, color, cols, { selected, active, repo });
  return paintCursorList(rows, cursor, pane, paintRow);
};

const joinFiles = (left, right, split, color, bodyH) => {
  const { leftW, rightW } = split;
  const blanks = [
    buttonFill(leftW, color),
    paintBodyFill(rightW, color, 'files'),
  ];
  const body = joinBodies(left.body, right.body, blanks, bodyH);
  const folderHits = placeHits(left.fileHits, 0, leftW, 'tree');
  const fileHits = folderHits
    .map((hit) => ({ ...hit, folder: true }))
    .concat(placeHits(right.fileHits, leftW, rightW));
  const scrollBars = left.scrollBars.concat(
    right.scrollBars.map((bar) => ({ ...bar, col: bar.col + leftW })),
  );
  const listScroll = right.listScroll;
  const joined = paneResult({ body, fileHits, listScroll, scrollBars });
  joined.folderScroll = left.listScroll;
  return joined;
};

const paintBodyFileTree = (view, width, color, bodyH, headerLines) => {
  const split = filesSplit(width);
  const { leftW, rightW } = split;
  const left = paintFolderList(view, leftW, color, bodyH, headerLines);
  const right = paintFileList(
    view,
    rightW,
    color,
    bodyH,
    headerLines,
    NAME_ROWS,
  );
  return joinFiles(left, right, split, color, bodyH);
};

module.exports = { paintBodyFiles, paintBodyFileTree };

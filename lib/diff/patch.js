'use strict';

const { clamp } = require('../common/utilities.js');

const LINE_MARK = { add: '+', del: '-' };
const CTX_TYPES = ['ctx', 'warn', 'note', 'noteSep'];

// The first line of the file ends with CRLF
const CRLF_FIRST = /^[^\n]*\r\n/;

const BINARY_ITEM = {
  hunk: null,
  blockId: null,
  patchAdd: '',
  patchRevert: '',
};

const isCtxType = (type) => CTX_TYPES.includes(type);

const splitHunk = (hunk) => {
  const { oldStart, oldCount, newStart, newCount, header } = hunk;
  const blocks = [];
  let current = null;
  let blockId = -1;
  const lines = hunk.lines.map((line) => {
    if (isCtxType(line.type)) {
      current = null;
      return { ...line, blockId: null };
    }
    if (!current) {
      blockId += 1;
      current = { id: blockId };
      blocks.push(current);
    }
    return { ...line, blockId };
  });
  const nextHunk = { oldStart, oldCount, newStart, newCount, header, lines };
  return { hunk: nextHunk, blocks };
};

const sideOf = (contextSide, blockId) => {
  if (typeof contextSide === 'string') return contextSide;
  return contextSide[blockId] ?? 'old';
};

const flattenBlock = (hunk, blockId, contextSide) => {
  const out = [];
  for (const line of hunk.lines) {
    if (line.blockId === blockId || isCtxType(line.type)) {
      out.push(line);
      continue;
    }
    const kept = sideOf(contextSide, line.blockId) === 'old' ? 'del' : 'add';
    if (line.type === kept) {
      const type = 'ctx';
      const { text, noNl, cr } = line;
      const synthetic = true;
      const row = { type, text, noNl, cr, synthetic };
      out.push(row);
    }
  }
  return out;
};

const countSides = (lines) => {
  let oldCount = 0;
  let newCount = 0;
  for (const line of lines) {
    if (line.type !== 'add') oldCount += 1;
    if (line.type !== 'del') newCount += 1;
  }
  return { oldCount, newCount };
};

const formatHunkHeader = (oldStart, oldCount, newStart, newCount) =>
  `@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`;

const formatPatch = (file, hunk, blockId, contextSide) => {
  const lines = flattenBlock(hunk, blockId, contextSide);
  const { oldCount, newCount } = countSides(lines);
  const { oldStart, newStart } = hunk;
  const header = formatHunkHeader(oldStart, oldCount, newStart, newCount);
  const parts = [...file.preamble, header];
  for (const line of lines) {
    const end = line.cr ? '\r' : '';
    parts.push(`${LINE_MARK[line.type] ?? ' '}${line.text}${end}`);
    if (line.noNl) parts.push('\\ No newline at end of file');
  }
  return `${parts.join('\n')}\n`;
};

const addBlockRange = (hunk, blockId) => {
  let newLine = hunk.newStart;
  let start = 0;
  let count = 0;
  for (const line of hunk.lines) {
    if (line.type === 'del') {
      if (line.blockId === blockId && start === 0) start = newLine;
      continue;
    }
    if (line.type === 'add' && line.blockId === blockId) {
      if (count === 0) start = newLine;
      count += 1;
    }
    newLine += 1;
  }
  if (start === 0) start = hunk.newStart;
  return { start, count };
};

// Where a change block is, as the `where` of a task names it: the path and
// the line the block starts at in the new file
const blockWhere = (rel, hunk, blockId) => {
  const line = hunk ? addBlockRange(hunk, blockId).start : 0;
  return line > 0 ? `${rel}:${line}` : rel;
};

const replaceBlockAdds = (content, hunk, blockId, text) => {
  const range = addBlockRange(hunk, blockId);
  const ended = content.endsWith('\n');
  const body = ended ? content.slice(0, -1) : content;
  const lines = content === '' ? [] : body.split('\n');
  const from = clamp(range.start - 1, 0, lines.length);
  const added = text === '' ? [] : text.split('\n');
  const atEnd = !ended && from + range.count >= lines.length;
  if (CRLF_FIRST.test(content)) {
    // The last line had no end; now lines follow it
    if (atEnd && from === lines.length && added.length) lines[from - 1] += '\r';
    const last = atEnd ? added.length - 1 : added.length;
    for (let index = 0; index < last; index++) added[index] += '\r';
  }
  lines.splice(from, range.count, ...added);
  return lines.join('\n') + (ended ? '\n' : '');
};

const indexSide = (origin) => (origin === 'staged' ? 'new' : 'old');

const synthesizeNewFile = (relPath, content) => {
  const normalized = content.replaceAll('\r\n', '\n');
  const noNl = normalized === '' || !normalized.endsWith('\n');
  const body = noNl ? normalized : normalized.slice(0, -1);
  const texts = body.split('\n');
  const lines = texts.map((text, index) => ({
    type: 'add',
    text,
    noNl: noNl && index === texts.length - 1,
    blockId: 0,
  }));
  const newCount = lines.length;
  const header = formatHunkHeader(0, 0, 1, newCount);
  const hunk = {
    oldStart: 0,
    oldCount: 0,
    newStart: 1,
    newCount,
    header,
    lines,
  };
  const preamble = [
    `diff --git a/${relPath} b/${relPath}`,
    'new file mode 100644',
    '--- /dev/null',
    `+++ b/${relPath}`,
  ];
  return {
    oldPath: relPath,
    newPath: relPath,
    isNew: true,
    isDeleted: false,
    isBinary: false,
    preamble,
    hunks: [hunk],
  };
};

const lazyPatch = (item, contextSide) => ({
  enumerable: true,
  configurable: true,
  get: () => formatPatch(item.file, item.hunk, item.blockId, contextSide),
});

// A patch holds the whole hunk and few blocks are ever applied, so it is
// made when it is read. The lines of a parsed hunk never change.
const blockItem = (block, side) =>
  Object.defineProperties(block, {
    patchAdd: lazyPatch(block, side),
    patchRevert: lazyPatch(block, 'new'),
  });

const itemsFromFiles = (files, origin) => {
  const items = [];
  const side = indexSide(origin);
  for (const file of files) {
    if (file.isBinary) {
      items.push({ origin, file, ...BINARY_ITEM });
      continue;
    }
    for (const rawHunk of file.hunks) {
      const { hunk, blocks } = splitHunk(rawHunk);
      for (const { id: blockId } of blocks) {
        items.push(blockItem({ origin, file, hunk, blockId }, side));
      }
    }
  }
  return items;
};

const refreshIndexPatches = (items, item) => {
  if (!item.hunk) return items;
  const isPeer = (other) => {
    const sameHunk = other.hunk === item.hunk;
    const sameFile = other.file === item.file;
    return sameHunk && sameFile;
  };
  const peers = items.filter(isPeer);
  const sides = {};
  for (const peer of peers) sides[peer.blockId] = indexSide(peer.origin);
  return items.map((other) => {
    if (!isPeer(other)) return other;
    // A spread would build the patches of every block
    const fields = Object.getOwnPropertyDescriptors(other);
    fields.patchAdd = lazyPatch(other, sides);
    return Object.defineProperties({}, fields);
  });
};

module.exports = {
  isCtxType,
  splitHunk,
  flattenBlock,
  countSides,
  formatHunkHeader,
  formatPatch,
  addBlockRange,
  blockWhere,
  replaceBlockAdds,
  synthesizeNewFile,
  itemsFromFiles,
  refreshIndexPatches,
};

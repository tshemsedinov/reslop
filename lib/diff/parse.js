'use strict';

const LINE_TYPE = { '+': 'add', '-': 'del', ' ': 'ctx' };

const HUNK_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/;

const QUOTED_PATHS = /^("(?:[^"\\]|\\.)*") ("(?:[^"\\]|\\.)*")$/;
const ESCAPED = /\\([0-7]{3}|.)/g;
const ESCAPES = {
  a: '\x07',
  b: '\b',
  t: '\t',
  n: '\n',
  v: '\v',
  f: '\f',
  r: '\r',
};

// Git writes a name with a quote, a backslash or a control character as a C
// string, where an octal escape is one byte of the UTF-8 text
const unquotePath = (quoted) => {
  const bytes = Buffer.from(quoted.slice(1, -1), 'utf8').toString('latin1');
  const plain = bytes.replace(ESCAPED, (match, code) => {
    if (code.length === 3) return String.fromCharCode(parseInt(code, 8));
    return ESCAPES[code] ?? code;
  });
  return Buffer.from(plain, 'latin1').toString('utf8');
};

const parseGitPaths = (line) => {
  const rest = line.slice('diff --git '.length);
  const quoted = QUOTED_PATHS.exec(rest);
  if (quoted) {
    const oldPath = unquotePath(quoted[1]).slice(2);
    return { oldPath, newPath: unquotePath(quoted[2]).slice(2) };
  }
  const mid = rest.lastIndexOf(' b/');
  if (mid < 0 || !rest.startsWith('a/')) return { oldPath: '', newPath: '' };
  return { oldPath: rest.slice(2, mid), newPath: rest.slice(mid + 3) };
};

const parsePathLine = (line) => {
  const space = line.indexOf(' ');
  if (space < 0) return '';
  let rest = line.slice(space + 1);
  if (rest.startsWith('"') && rest.endsWith('"')) {
    rest = unquotePath(rest);
  } else {
    const tab = rest.indexOf('\t');
    if (tab >= 0) rest = rest.slice(0, tab);
  }
  if (rest.startsWith('a/') || rest.startsWith('b/')) return rest.slice(2);
  return rest;
};

const parseCount = (text) => (text === undefined ? 1 : parseInt(text, 10));

// The lines a hunk header promises. Inside them a deleted "-- x" reads as
// "--- x", so only the counts tell file content from the next header.
class HunkSpan {
  constructor() {
    this.oldLeft = 0;
    this.newLeft = 0;
  }

  open(header) {
    const match = HUNK_RE.exec(header);
    this.oldLeft = match ? parseCount(match[2]) : 0;
    this.newLeft = match ? parseCount(match[4]) : 0;
  }

  // True when the line is content of the open hunk
  take(line) {
    const mark = line[0];
    if (mark === '\\') return true;
    const isOld = mark !== '+';
    const isNew = mark !== '-';
    if (isOld && isNew && line !== '' && mark !== ' ') return false;
    if (isOld && this.oldLeft === 0) return false;
    if (isNew && this.newLeft === 0) return false;
    if (isOld) this.oldLeft -= 1;
    if (isNew) this.newLeft -= 1;
    return true;
  }
}

const startGitFile = (line, context) => {
  if (context.file) context.files.push(context.file);
  context.hunk = null;
  context.file = {
    ...parseGitPaths(line),
    isNew: false,
    isDeleted: false,
    isBinary: false,
    preamble: [line],
    hunks: [],
  };
};

const markBinary = (line, context) => {
  context.file.isBinary = true;
  context.file.preamble.push(line);
  context.hunk = null;
};

const markNewFile = (line, context) => {
  context.file.isNew = true;
  context.file.preamble.push(line);
};

const markDeleted = (line, context) => {
  context.file.isDeleted = true;
  context.file.preamble.push(line);
};

const setOldPath = (line, context) => {
  const parsed = parsePathLine(line);
  if (parsed === '/dev/null') context.file.isNew = true;
  else context.file.oldPath = parsed;
  context.file.preamble.push(line);
};

const setNewPath = (line, context) => {
  const parsed = parsePathLine(line);
  if (parsed === '/dev/null') context.file.isDeleted = true;
  else context.file.newPath = parsed;
  context.file.preamble.push(line);
};

const startHunk = (header, context) => {
  const match = HUNK_RE.exec(header);
  if (!match) return;
  context.span.open(header);
  context.hunk = {
    oldStart: parseInt(match[1], 10),
    oldCount: parseCount(match[2]),
    newStart: parseInt(match[3], 10),
    newCount: parseCount(match[4]),
    header,
    lines: [],
  };
  context.file.hunks.push(context.hunk);
};

const DIFF_PREFIX = [
  { prefix: 'diff --git ', apply: startGitFile, needFile: false },
  { prefix: 'Binary files ', apply: markBinary, needFile: true },
  { prefix: 'GIT binary', apply: markBinary, needFile: true },
  { prefix: 'new file mode', apply: markNewFile, needFile: true },
  { prefix: 'deleted file mode', apply: markDeleted, needFile: true },
  { prefix: '--- ', apply: setOldPath, needFile: true },
  { prefix: '+++ ', apply: setNewPath, needFile: true },
  { prefix: '@@ ', apply: startHunk, needFile: true },
];

const takeHunkLine = (raw, hunk) => {
  const cr = raw.endsWith('\r');
  const line = cr ? raw.slice(0, -1) : raw;
  if (line.startsWith('\\')) {
    const prev = hunk.lines[hunk.lines.length - 1];
    if (prev) prev.noNl = true;
    return;
  }
  const type = LINE_TYPE[line[0]];
  const text = type ? line.slice(1) : line;
  hunk.lines.push({ type: type ?? 'ctx', text, noNl: false, cr });
};

const parseDiff = (text) => {
  const files = [];
  if (!text) return files;
  const rawLines = text.split('\n');
  if (rawLines.at(-1) === '') rawLines.pop();
  const context = { files, file: null, hunk: null, span: new HunkSpan() };
  for (const raw of rawLines) {
    if (context.hunk && context.span.take(raw)) {
      takeHunkLine(raw, context.hunk);
      continue;
    }
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    const rule = DIFF_PREFIX.find((entry) => line.startsWith(entry.prefix));
    if (rule) {
      if (rule.needFile && !context.file) continue;
      rule.apply(line, context);
      continue;
    }
    if (!context.file) continue;
    if (context.hunk) takeHunkLine(raw, context.hunk);
    else context.file.preamble.push(line);
  }
  if (context.file) files.push(context.file);
  return files;
};

module.exports = { HunkSpan, parseDiff };

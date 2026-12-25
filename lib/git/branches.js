'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { oneLine, trimText, escapeRegExp } = require('../common/utilities.js');
const { shortAge } = require('../common/format.js');
const { requireOk, runGit, gitOk } = require('./worktree.js');

const BRANCH_FORMAT = [
  '%(HEAD)',
  '%(refname:short)',
  '%(objectname:short)',
  '%(committerdate:relative)',
  '%(upstream:track)',
  '%(subject)',
].join('%09');
const ORIGIN_HEAD = 'refs/remotes/origin/HEAD';
const ORIGIN_PREFIX = 'origin/';
const NO_COMMIT = 'empty commit';
const DEFAULT_BRANCHES = ['main', 'master'];
const PUSH_REJECTED = [
  'non-fast-forward',
  'failed to push some refs',
  'updates were rejected',
];
const COMMIT_FIELDS = ['%H', '%h', '%an', '%ae', '%ar', '%ai', '%D', '%s'];
const COMMIT_FORMAT = `${COMMIT_FIELDS.join('%x1f')}%x1e%B`;
const COMMIT_LIMIT = 256;
const UNIT = '\x1f';
const RECORD = '\x1e';
const TAG_REF = /^tag: /;
const REMOTE_HEAD = /\/HEAD(?: -> |$)/;
const STAT_LEAD = /^\n* *\d+ files? changed[^\n]*\n?/;
const FIXUP_MARK = 'fixup!';
const AUTOSQUASH_ARGS = [
  '-c',
  'sequence.editor=:',
  'rebase',
  '--interactive',
  '--rebase-merges',
  '--autosquash',
];
// Without --rebase-merges git replays a merge as a flat list of commits
const REBASE_EDIT = ['rebase', '--interactive', '--rebase-merges'];
const REBASE_DIRS = ['rebase-merge', 'rebase-apply'];
const REBASE_TODO = path.join(__dirname, 'rebase-todo.js');

const STAT_WORDS = {
  insertion: /(\d+) insertion/,
  deletion: /(\d+) deletion/,
};

const UPSTREAM_ARGS = [
  'rev-parse',
  '--abbrev-ref',
  '--symbolic-full-name',
  '@{upstream}',
];

const required = (value, message) => {
  const text = trimText(value);
  if (!text) throw new Error(message);
  return text;
};

const branchName = (name) => required(name, 'empty branch name');

const messageBody = (message) => {
  const text = `${message ?? ''}`;
  return text.endsWith('\n') ? text : `${text}\n`;
};

const commitMessage = async (top, sha) => {
  const spec = trimText(sha) || 'HEAD';
  const result = await runGit(['log', '-1', '--format=%B', spec], top);
  return result.status === 0 ? result.stdout.trimEnd() : '';
};

const lastMessage = (top) => commitMessage(top, 'HEAD');

const isShownRef = (name) => {
  if (!name || TAG_REF.test(name)) return false;
  return name === 'HEAD' || !REMOTE_HEAD.test(name);
};

const formatCommitRefs = (raw) => {
  const names = trimText(raw).split(', ');
  return names
    .map((name) => name.trim())
    .filter(isShownRef)
    .join(', ');
};

const parseCommitRecord = (record, index) => {
  const cut = record.indexOf(RECORD);
  if (cut < 0) return null;
  const parts = record
    .slice(0, cut)
    .split(UNIT)
    .map((part) => part.trim());
  if (parts.length < COMMIT_FIELDS.length || !parts[0]) return null;
  const sha = parts[0];
  const body = record.slice(cut + 1).trimEnd();
  return {
    sha,
    shortSha: parts[1] || sha.slice(0, 7),
    author: parts[2],
    email: parts[3],
    date: shortAge(parts[4]),
    when: parts[5],
    refs: formatCommitRefs(parts[6]),
    subject: parts[7] || body.split('\n')[0].trim(),
    body,
    added: 0,
    removed: 0,
    head: index === 0,
  };
};

const statCount = (stat, word) => {
  const match = STAT_WORDS[word].exec(stat);
  return match ? parseInt(match[1], 10) : 0;
};

const listCommits = async (top) => {
  const args = [
    'log',
    '-z',
    '--shortstat',
    `--format=${COMMIT_FORMAT}`,
    `--max-count=${COMMIT_LIMIT}`,
  ];
  const result = requireOk(await runGit(args, top), 'log failed');
  const commits = [];
  for (const chunk of result.stdout.split('\0')) {
    const stat = STAT_LEAD.exec(chunk);
    const last = commits.at(-1);
    if (stat && last) {
      last.added = statCount(stat[0], 'insertion');
      last.removed = statCount(stat[0], 'deletion');
    }
    const rest = stat ? chunk.slice(stat[0].length) : chunk;
    if (!rest) continue;
    const entry = parseCommitRecord(rest, commits.length);
    if (entry) commits.push(entry);
  }
  return commits;
};

const parseTrack = (text) => {
  const raw = trimText(text).replace(/^\[|\]$/g, '');
  const ahead = /ahead (\d+)/.exec(raw);
  const behind = /behind (\d+)/.exec(raw);
  const aheadCount = ahead ? Number(ahead[1]) : 0;
  const behindCount = behind ? Number(behind[1]) : 0;
  const gone = raw === 'gone';
  return { ahead: aheadCount, behind: behindCount, gone };
};

const parseBranchLine = (line) => {
  const parts = line.split('\t');
  const name = trimText(parts[1]);
  if (!name) return null;
  return {
    name,
    current: parts[0].includes('*'),
    sha: trimText(parts[2]),
    date: shortAge(parts[3]),
    subject: parts.slice(5).join('\t').trim(),
    ...parseTrack(parts[4]),
  };
};

const defaultBranch = (result, names) => {
  const ref = result.status === 0 ? result.stdout.trim() : '';
  let remote = ref;
  if (ref.startsWith(ORIGIN_PREFIX)) {
    remote = ref.slice(ORIGIN_PREFIX.length);
  }
  if (names.has(remote)) return remote;
  return DEFAULT_BRANCHES.find((name) => names.has(name)) ?? '';
};

const listBranches = async (top) => {
  const args = ['for-each-ref', `--format=${BRANCH_FORMAT}`, 'refs/heads'];
  const results = await Promise.all([
    runGit(args, top),
    runGit(['symbolic-ref', '--short', ORIGIN_HEAD], top),
  ]);
  const result = requireOk(results[0], 'branch failed');
  const lines = result.stdout.split('\n').filter(Boolean);
  const branches = lines.map(parseBranchLine).filter(Boolean);
  const names = new Set(branches.map((entry) => entry.name));
  const primary = defaultBranch(results[1], names);
  return branches.map((entry) => ({
    ...entry,
    isDefault: entry.name === primary,
  }));
};

const hasStaged = async (top) => {
  const result = await runGit(['diff', '--cached', '--quiet'], top);
  return result.status === 1;
};

const resolveCommits = async (top, specs) => {
  const result = await runGit(['rev-parse', ...specs], top);
  return requireOk(result, 'rev-parse failed').stdout.trim().split('\n');
};

const commitAndHead = async (top, sha) => {
  const shas = await resolveCommits(top, [required(sha, NO_COMMIT), 'HEAD']);
  return { commit: shas[0], head: shas[1] };
};

const parentOf = async (top, sha) => {
  const parent = await runGit(['rev-parse', '--verify', `${sha}^`], top);
  return parent.status === 0 ? parent.stdout.trim() : '';
};

const rebaseRange = async (top, sha) => {
  const parent = await parentOf(top, sha);
  return parent || '--root';
};

const rebase = async (top, args, extra) => {
  const result = await runGit(args, top, extra);
  if (result.status === 0) return;
  await runGit(['rebase', '--abort'], top);
  requireOk(result, 'rebase failed');
};

const lineParts = (text) => text.match(/[^\n]*\n|[^\n]+/g) ?? [];

const markerLine = (line) => line.replace(/[\r\n]+$/, '');

const marker = (line, char, width) => {
  const escaped = escapeRegExp(char);
  return new RegExp(`^${escaped}{${width}}(?: .*)?$`).test(markerLine(line));
};

const mergedSides = (left, right) => {
  const max = Math.min(left.length, right.length);
  let overlap = 0;
  for (let size = 1; size <= max; size++) {
    const tail = left.slice(-size).join('');
    const head = right.slice(0, size).join('');
    if (tail === head) overlap = size;
  }
  return left.concat(right.slice(overlap));
};

// The lines from `from` up to the marker that ends a side, or null if the
// marker is missing or another conflict starts inside
const conflictSide = (lines, from, char, width) => {
  const side = [];
  let end = from;
  while (end < lines.length && !marker(lines[end], char, width)) {
    if (/^(<{7,}|\|{7,})/.test(markerLine(lines[end]))) return null;
    side.push(lines[end++]);
  }
  return end === lines.length ? null : { side, end };
};

const TAKE_SIDE = {
  ours: (left) => left,
  theirs: (left, right) => right,
  both: mergedSides,
};

// Keep one side, or both, of ordinary two-way Git conflict markers.
// `both` folds a repeated boundary so identical changes stay identical.
const resolveConflictText = (text, side) => {
  if (!Object.hasOwn(TAKE_SIDE, side) || text.includes('\0')) return null;
  const lines = lineParts(text);
  const merged = [];
  let found = false;
  for (let at = 0; at < lines.length; at++) {
    const start = /^(<{7,})(?: .*)?$/.exec(markerLine(lines[at]));
    if (!start) {
      merged.push(lines[at]);
      continue;
    }
    const width = start[1].length;
    const left = conflictSide(lines, at + 1, '=', width);
    if (!left) return null;
    const right = conflictSide(lines, left.end + 1, '>', width);
    if (!right) return null;
    merged.push(...TAKE_SIDE[side](left.side, right.side));
    at = right.end;
    found = true;
  }
  return found ? merged.join('') : null;
};

const readSource = async (file) => {
  try {
    return await fs.promises.readFile(file, 'utf8');
  } catch {
    return null;
  }
};

const resolveWorktreeFile = async (top, rel, side) => {
  const file = path.join(top, rel);
  const source = await fs.promises.readFile(file, 'utf8');
  const text = resolveConflictText(source, side);
  if (text === null) throw new Error('no supported conflict');
  await fs.promises.writeFile(file, text);
  requireOk(await runGit(['add', '--', rel], top), 'cannot stage resolution');
};

const resolveRebaseConflicts = async (top) => {
  const listed = await runGit(
    ['diff', '--name-only', '--diff-filter=U', '-z'],
    top,
  );
  if (listed.status !== 0) return false;
  const names = listed.stdout.split('\0').filter(Boolean);
  if (!names.length) return false;
  const resolved = [];
  for (const name of names) {
    const file = path.join(top, name);
    const source = await readSource(file);
    if (source === null) return false;
    const text = resolveConflictText(source, 'both');
    if (text === null) return false;
    resolved.push({ file, text });
  }
  for (const entry of resolved) {
    await fs.promises.writeFile(entry.file, entry.text);
  }
  const added = await runGit(['add', '--', ...names], top);
  return added.status === 0;
};

const rebaseInProgress = async (top) => {
  const dirs = REBASE_DIRS.flatMap((name) => ['--git-path', name]);
  const { stdout } = await gitOk(['rev-parse', ...dirs], top);
  const paths = stdout.trim().split(/\r?\n/);
  return paths.some((dir) => fs.existsSync(path.resolve(top, dir)));
};

const requireNoRebase = async (top) => {
  if (await rebaseInProgress(top)) {
    throw new Error('rebase already in progress');
  }
};

const rebaseBranch = async (top, onto) => {
  const target = branchName(onto);
  await requireNoRebase(top);
  let result = await runGit(['rebase', target], top);
  try {
    while (result.status !== 0) {
      const resolved = await resolveRebaseConflicts(top);
      if (!resolved) requireOk(result, 'rebase failed');
      result = await runGit(
        ['-c', 'core.editor=true', 'rebase', '--continue'],
        top,
      );
    }
  } catch (error) {
    if (await rebaseInProgress(top)) {
      requireOk(
        await runGit(['rebase', '--abort'], top),
        'rebase rollback failed',
      );
    }
    throw error;
  }
};

const checkoutBranch = async (top, name) => {
  const result = await runGit(['checkout', branchName(name)], top);
  requireOk(result, 'checkout failed');
};

const createBranch = async (top, name) => {
  const result = await runGit(['checkout', '-b', branchName(name)], top);
  requireOk(result, 'checkout failed');
};

const dropBranch = async (top, name) => {
  const result = await runGit(['branch', '-D', branchName(name)], top);
  requireOk(result, 'drop failed');
};

const pullChanges = async (top) => {
  requireOk(await runGit(['pull'], top), 'pull failed');
};

const commitChanges = async (top, kind, message) => {
  const args = ['commit'];
  if (kind === 'amend') args.push('--amend');
  args.push('-F', '-');
  await gitOk(args, top, { input: messageBody(message) });
};

const updateCommit = async (top, sha) => {
  const { commit, head } = await commitAndHead(top, sha);
  if (commit === head) {
    await gitOk(['commit', '--amend', '--no-edit'], top);
    return;
  }
  await gitOk(['commit', '--fixup', commit], top);
  const range = await rebaseRange(top, commit);
  try {
    await rebase(top, [...AUTOSQUASH_ARGS, range]);
  } catch (error) {
    await runGit(['reset', '--soft', 'HEAD~1'], top);
    throw error;
  }
};

const dropCommit = async (top, sha) => {
  const { commit, head } = await commitAndHead(top, sha);
  const parent = await parentOf(top, commit);
  if (!parent) throw new Error('cannot drop root commit');
  if (commit === head) {
    const result = await runGit(['reset', '--soft', 'HEAD~1'], top);
    requireOk(result, 'drop failed');
    return;
  }
  const onto = ['--onto', parent, commit];
  await rebase(top, ['rebase', '--rebase-merges', ...onto]);
};

// Edits the todo list of a rebase with a script of our own, see there for
// the fields of a selection
const rebaseTodo = async (top, oldest, selection) => {
  const node = JSON.stringify(process.execPath);
  const script = JSON.stringify(REBASE_TODO);
  const env = {
    GIT_SEQUENCE_EDITOR: `${node} ${script}`,
    RESLOP_SELECTION: JSON.stringify(selection),
  };
  const range = await rebaseRange(top, oldest);
  await rebase(top, [...REBASE_EDIT, range], { env });
};

const withMessageFile = async (message, run) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reslop-message-'));
  try {
    const messageFile = path.join(dir, 'MSG');
    fs.writeFileSync(messageFile, message);
    await run(messageFile);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
};

const commitsOnHead = async (top, shas) => {
  const specs = shas.map((sha) => required(sha, NO_COMMIT));
  const selected = await resolveCommits(top, specs);
  const history = await gitOk(['rev-list', 'HEAD'], top);
  const ordered = history.stdout.trim().split('\n');
  const missing = selected.some((sha) => !ordered.includes(sha));
  if (missing) throw new Error('commit is not on the current branch');
  const oldest = ordered.findLast((sha) => selected.includes(sha));
  return { selected, head: ordered[0], oldest };
};

const dropCommits = async (top, shas) => {
  await requireNoRebase(top);
  if (!shas.length) return;
  const { selected, oldest } = await commitsOnHead(top, shas);
  const parent = await parentOf(top, oldest);
  if (!parent) throw new Error('cannot drop root commit');
  await rebaseTodo(top, oldest, { shas: selected, action: 'drop' });
};

const updateCommitTimes = async (top, shas) => {
  await requireNoRebase(top);
  if (!shas.length) return;
  const { selected, head, oldest } = await commitsOnHead(top, shas);
  if (selected.length === 1 && oldest === head) {
    const amend = ['commit', '--amend', '--only', '--no-edit', '--date=now'];
    await gitOk(amend, top);
    return;
  }
  await rebaseTodo(top, oldest, { shas: selected, action: 'time' });
};

const squashCommits = async (top, shas, message) => {
  await requireNoRebase(top);
  if (!shas.length) return;
  const { selected, oldest } = await commitsOnHead(top, shas);
  if (selected.length < 2) throw new Error('select commits to squash');
  const body = messageBody(required(message, 'empty commit message'));
  await withMessageFile(body, (messageFile) => {
    const selection = { shas: selected, action: 'squash', messageFile };
    return rebaseTodo(top, oldest, selection);
  });
};

const fixupRest = (subject) => {
  let text = subject;
  while (text.startsWith(FIXUP_MARK)) {
    text = text.slice(FIXUP_MARK.length).trim();
  }
  return text;
};

const shaWithSubject = (log, subject) => {
  for (const line of log.split('\n')) {
    const cut = line.indexOf(UNIT);
    if (cut < 0 || line.slice(cut + 1).trim() !== subject) continue;
    return line.slice(0, cut).trim();
  }
  return '';
};

const fixupTarget = async (top, commit) => {
  const shown = await runGit(['log', '-1', '--format=%s', commit], top);
  const subject = requireOk(shown, 'log failed').stdout.trim();
  if (!subject.startsWith(FIXUP_MARK)) throw new Error('not a fixup commit');
  const want = fixupRest(subject);
  if (!want) throw new Error('no fixup target');
  const log = await runGit(['log', '--format=%H%x1f%s', `${commit}^`], top);
  const original = log.status === 0 ? shaWithSubject(log.stdout, want) : '';
  if (!original) throw new Error('no fixup target');
  return original;
};

const applyFixup = async (top, sha) => {
  await requireNoRebase(top);
  const shas = await resolveCommits(top, [required(sha, NO_COMMIT)]);
  const target = await fixupTarget(top, shas[0]);
  await rebaseTodo(top, target, { shas, action: 'apply', target });
};

// With now the author date moves to the current time
const rewordCommit = async (top, sha, message, options = {}) => {
  const { commit, head } = await commitAndHead(top, sha);
  const input = messageBody(message);
  const now = Boolean(options.now);
  if (commit === head) {
    const date = now ? ['--date=now'] : [];
    const args = ['commit', '--amend', '--only', ...date, '-F', '-'];
    await gitOk(args, top, { input });
    return;
  }
  await withMessageFile(input, (messageFile) => {
    const edit = { shas: [], action: 'reword', messageFile, now };
    return rebaseTodo(top, commit, { ...edit, target: commit });
  });
};

const pushArgs = (force, branch) => {
  const args = ['push'];
  if (force) args.push('--force-with-lease');
  if (branch) args.push('--set-upstream', 'origin', branch);
  return args;
};

const pushError = (text) => {
  const lower = text.toLowerCase();
  const rejected = PUSH_REJECTED.some((token) => lower.includes(token));
  const message = rejected ? 'push rejected' : oneLine(text, 'git failed');
  const error = new Error(message);
  error.rejected = rejected;
  return error;
};

const pushChanges = async (top, force) => {
  const useForce = force === true;
  const head = await runGit(['rev-parse', '--abbrev-ref', 'HEAD'], top);
  const branch = head.stdout.trim() || 'HEAD';
  const upstream = await runGit(UPSTREAM_ARGS, top);
  const tracked = upstream.status === 0 ? '' : branch;
  let result = await runGit(pushArgs(useForce, tracked), top);
  const output = (result.stderr || result.stdout).toLowerCase();
  if (result.status !== 0 && output.includes('no upstream')) {
    result = await runGit(pushArgs(useForce, branch), top);
  }
  if (result.status === 0) return;
  throw pushError(result.stderr || result.stdout || 'push failed');
};

module.exports = {
  commitMessage,
  lastMessage,
  listCommits,
  parseTrack,
  listBranches,
  hasStaged,
  rebaseBranch,
  resolveConflictText,
  resolveWorktreeFile,
  checkoutBranch,
  createBranch,
  dropBranch,
  pullChanges,
  commitChanges,
  updateCommit,
  dropCommit,
  dropCommits,
  updateCommitTimes,
  squashCommits,
  applyFixup,
  rewordCommit,
  pushChanges,
};

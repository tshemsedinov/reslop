'use strict';

const fs = require('node:fs');
const path = require('node:path');

const { runProc, isAbort, abortError } = require('../common/process.js');
const { oneLine, cmpEn } = require('../common/utilities.js');
const diff = require('../diff/diff.js');
const { synthesizeNewFile, itemsFromFiles } = diff;
const files = require('../common/files.js');
const { groupByPath, itemPath, isReadOnlyOrigin, lineDelta } = files;
const { REVIEW_DIR, hasSegment } = files;
const { worktreeRoot, branchOf, remoteOrigin } = require('./local.js');
const { HunkSpan, parseDiff } = require('../diff/parse.js');
const { replaceBlockAdds } = require('../diff/patch.js');

const STAGED_TITLE = 'Changes to be committed:\n';

const WORK_TITLE = 'Changes not staged for commit:\n';

const UNTRACKED_TITLE = 'Untracked files:\n';

const PREFIX = {
  staged: { left: 'c/', right: 'i/' },
  work: { left: 'i/', right: 'w/' },
};

const DIFF_HEADS = [
  'diff --git ',
  'index ',
  '--- ',
  '+++ ',
  '@@ ',
  'new file ',
  'deleted file ',
  'old mode ',
  'new mode ',
  'similarity ',
  'rename ',
  'Binary files ',
];

const GIT_CONFIG = [
  '-c',
  'core.quotepath=false',
  '-c',
  'i18n.logOutputEncoding=utf-8',
];

const DIFF_OPTS = [
  '--no-color',
  '--no-ext-diff',
  '--no-renames',
  '--src-prefix=a/',
  '--dst-prefix=b/',
  '-U3',
];

// The exit code of git apply for a patch that does not fit; a fatal is 128
const PATCH_REJECTED = 1;

const BINARY_SIZE = 1000000;

const STATUS_ARGS = [
  '-c',
  'core.quotepath=false',
  '-c',
  'color.ui=false',
  '-c',
  'diff.renames=false',
  '-c',
  'status.displayCommentPrefix=false',
  'status',
  '-vv',
  '--no-renames',
  '--no-ahead-behind',
  '-uall',
];

const STATUS_ENV = { LC_MESSAGES: 'C', LANGUAGE: 'C' };

const UNTRACKED_READS = 16;

const isDiffHead = (line) => DIFF_HEADS.some((head) => line.startsWith(head));

const untrackedOf = (text) => {
  const at = text.indexOf(UNTRACKED_TITLE);
  if (at < 0) return [];
  const rest = text.slice(at + UNTRACKED_TITLE.length);
  const stop = rest.indexOf('\ndiff --git ');
  const block = stop < 0 ? rest : rest.slice(0, stop);
  const names = [];
  for (const line of block.split('\n')) {
    if (line.startsWith('\t')) names.push(line.slice(1));
  }
  return names;
};

const rewritePath = (value, from, to) => {
  if (value === '/dev/null') return value;
  if (!value.startsWith(from)) return '';
  return `${to}${value.slice(from.length)}`;
};

const rewriteGit = (line, left, right) => {
  const rest = line.slice('diff --git '.length);
  const mid = ` ${right}`;
  const at = rest.indexOf(mid);
  if (!rest.startsWith(left) || at < 0) return '';
  const oldPath = rest.slice(left.length, at);
  const newPath = rest.slice(at + mid.length);
  return `diff --git a/${oldPath} b/${newPath}`;
};

const rewriteBinary = (line, left, right) => {
  const match = /^Binary files (.+) and (.+) differ$/.exec(line);
  if (!match) return line;
  const oldPath = rewritePath(match[1], left, 'a/');
  const newPath = rewritePath(match[2], right, 'b/');
  if (!oldPath || !newPath) return '';
  return `Binary files ${oldPath} and ${newPath} differ`;
};

const rewriteMarker = (line, mark, from, to) => {
  if (!line.startsWith(mark)) return line;
  const value = line.slice(mark.length);
  if (value === '/dev/null') return line;
  const next = rewritePath(value, from, to);
  if (!next) return '';
  return `${mark}${next}`;
};

const REWRITE = {
  'diff --git ': rewriteGit,
  'Binary files ': rewriteBinary,
  '--- ': (line, left) => rewriteMarker(line, '--- ', left, 'a/'),
  '+++ ': (line, left, right) => rewriteMarker(line, '+++ ', right, 'b/'),
};
const REWRITE_PREFIXES = Object.keys(REWRITE);

const rewritten = (line, left, right) => {
  const prefix = REWRITE_PREFIXES.find((start) => line.startsWith(start));
  return prefix ? REWRITE[prefix](line, left, right) : line;
};

// git status -vv labels the sides c/ (HEAD), i/ (index) and w/ (worktree).
// The diff parser wants the a/ and b/ labels of git diff. File content is
// always prefixed inside a diff, so only a real title starts a line.
const sectionDiff = (text, title, side) => {
  const at = text.indexOf(`\n${title}diff --git `);
  if (at < 0) return '';
  const { left, right } = PREFIX[side];
  const span = new HunkSpan();
  const lines = [];
  for (const line of text.slice(at + 1 + title.length).split('\n')) {
    if (span.take(line)) {
      lines.push(line);
      continue;
    }
    if (!isDiffHead(line)) break;
    span.open(line);
    const next = rewritten(line, left, right);
    if (!next) return null;
    lines.push(next);
  }
  return `${lines.join('\n')}\n`;
};

// Null when this git prints diffs in a shape we do not rewrite
const parseStatus = (text) => {
  const raw = `${text ?? ''}`;
  // Status omits conflict contents; the ordinary diff needs --ours to
  // avoid combined hunks, which the parser does not accept.
  if (/^\* Unmerged path /m.test(raw)) return null;
  const staged = sectionDiff(raw, STAGED_TITLE, 'staged');
  const work = sectionDiff(raw, WORK_TITLE, 'work');
  if (staged === null || work === null) return null;
  const untracked = untrackedOf(raw);
  // Git quotes a name with a quote, a backslash or a control character
  if (untracked.some((name) => name.startsWith('"'))) return null;
  return { staged, work, untracked };
};

const gitOptions = (cwd, extra) => ({
  cwd,
  env: {
    ...process.env,
    GIT_OPTIONAL_LOCKS: '0',
    GIT_TERMINAL_PROMPT: '0',
    GCM_INTERACTIVE: 'Never',
    ...extra.env,
  },
  input: extra.input,
  signal: extra.signal,
});

const gitResult = (result) => {
  if (!result.error) return result;
  if (isAbort(result.error)) throw result.error;
  if (result.error.code === 'ENOENT') throw new Error('git not found');
  throw result.error;
};

const requireOk = (result, fallback = 'git failed') => {
  if (result.status === 0) return result;
  const message = result.stderr || result.stdout || fallback;
  throw new Error(oneLine(message, fallback));
};

const runGit = async (args, cwd, extra = {}) => {
  const result = await runProc('git', args, gitOptions(cwd, extra));
  return gitResult(result);
};

const command = (args, extra = {}) => ({
  args,
  input: extra.input,
  env: extra.env,
});

const runSteps = async (steps, top, signal) => {
  try {
    let step = steps.next();
    while (!step.done) {
      const extra = { ...step.value, signal };
      step = steps.next(await runGit(step.value.args, top, extra));
    }
    return step.value;
  } finally {
    steps.return();
  }
};

const gitOp =
  (op) =>
  (top, ...args) =>
    runSteps(op(...args), top);

const pathArgs = (paths) => (paths.length ? ['--', ...paths] : []);

const diffArgs = (revs, paths) => [
  ...GIT_CONFIG,
  'diff',
  ...DIFF_OPTS,
  ...revs,
  ...pathArgs(paths),
];

const commitDiffArgs = (commit, parent, paths) => {
  if (parent.status === 0) {
    return diffArgs([parent.stdout.trim(), commit], paths);
  }
  return [
    ...GIT_CONFIG,
    'diff-tree',
    '--no-commit-id',
    '--root',
    '-p',
    ...DIFF_OPTS,
    commit,
    ...pathArgs(paths),
  ];
};

const untrackedArgs = (paths) => [
  'ls-files',
  '-o',
  '--exclude-standard',
  '-z',
  ...pathArgs(paths),
];

const isReviewFile = (rel) => hasSegment(rel, REVIEW_DIR);

const isDirEntry = (rel) => rel.endsWith('/');

const dropReviewItems = (items) =>
  items.filter((item) => !isReviewFile(itemPath(item)));

const isBinaryBuffer = (buffer) =>
  buffer.length > BINARY_SIZE || buffer.includes(0);

const namesFromLs = (stdout) => stdout.split('\0').filter(Boolean);

const reviewableNames = (names) => {
  const keep = (rel) => !isReviewFile(rel) && !isDirEntry(rel);
  return names.filter(keep);
};

const listScopeFiles = async (top, paths = [], options = {}) => {
  const rev = options.commit;
  const scope = pathArgs(paths);
  let args = ['ls-files', '-co', '--exclude-standard', '-z', ...scope];
  if (rev) args = ['ls-tree', '-r', '--name-only', '-z', rev, ...scope];
  const result = requireOk(await runGit(args, top), 'ls-files failed');
  const names = reviewableNames(namesFromLs(result.stdout));
  names.sort((left, right) => cmpEn(left, right));
  return names;
};

const binaryNewFile = (rel) => ({
  oldPath: rel,
  newPath: rel,
  isNew: true,
  isDeleted: false,
  isBinary: true,
  preamble: [`diff --git a/${rel} b/${rel}`, 'new file mode 100644'],
  hunks: [],
});

const untrackedFile = (rel, buffer) => {
  if (isBinaryBuffer(buffer)) return binaryNewFile(rel);
  const text = buffer.toString('utf8');
  return synthesizeNewFile(rel, text);
};

const isGone = (error) => error.code === 'ENOENT' || error.code === 'EISDIR';

const readUntracked = async (top, rel) => {
  try {
    return untrackedFile(rel, await fs.promises.readFile(path.join(top, rel)));
  } catch (error) {
    // An unreadable file is still a change, and no reason to fail the rest
    return isGone(error) ? null : binaryNewFile(rel);
  }
};

const untrackedItems = async (top, names) => {
  const rels = reviewableNames(names);
  const files = [];
  for (let at = 0; at < rels.length; at += UNTRACKED_READS) {
    const batch = rels.slice(at, at + UNTRACKED_READS);
    const read = await Promise.all(batch.map((rel) => readUntracked(top, rel)));
    for (const file of read) if (file) files.push(file);
  }
  return itemsFromFiles(files, 'untracked');
};

const gitText = async (top, spec) => {
  const result = await runGit(['show', spec], top);
  return result.status === 0 ? result.stdout : '';
};

const worktreeText = async (top, rel) => {
  try {
    return await fs.promises.readFile(path.join(top, rel), 'utf8');
  } catch {
    return '';
  }
};

const indexedText = async (top, rel) => {
  const staged = await gitText(top, `:${rel}`);
  return staged || gitText(top, `HEAD:${rel}`);
};

const fileText = async (top, rel, rev) => {
  if (!rel) return '';
  if (rev) return gitText(top, `${rev}:${rel}`);
  return worktreeText(top, rel);
};

const DEP_SIDES = {
  untracked: (top, rel) => ['', worktreeText(top, rel)],
  staged: (top, rel) => [gitText(top, `HEAD:${rel}`), gitText(top, `:${rel}`)],
  unstaged: (top, rel) => [indexedText(top, rel), worktreeText(top, rel)],
  commit: (top, rel, rev) => [
    gitText(top, `${rev}^:${rel}`),
    gitText(top, `${rev}:${rel}`),
  ],
};

const readDepSides = async (top, rev, origin, rel) => {
  const known = Object.hasOwn(DEP_SIDES, origin);
  if (!known || (origin === 'commit' && !rev)) {
    return { oldText: '', newText: '' };
  }
  const reads = DEP_SIDES[origin](top, rel, rev);
  const results = await Promise.all(reads);
  const oldText = results[0];
  const newText = results[1];
  return { oldText, newText };
};

const toplevelGit = async (cwd, signal) => {
  const args = ['rev-parse', '--show-toplevel'];
  const result = await runGit(args, cwd, { signal });
  if (result.status !== 0) throw new Error('not a git repository');
  return result.stdout.trim();
};

const toplevel = async (cwd, signal) => {
  if (signal && signal.aborted) throw abortError();
  if (process.env.GIT_DIR || process.env.GIT_WORK_TREE) {
    return toplevelGit(cwd, signal);
  }
  const found = worktreeRoot(cwd);
  if (found) return found;
  return toplevelGit(cwd, signal);
};

const resolveRev = async (cwd, spec) => {
  if (!spec) return null;
  const args = ['rev-parse', '--verify', `${spec}^{commit}`];
  const result = await runGit(args, await toplevel(cwd));
  return result.status === 0 ? result.stdout.trim() : null;
};

const shortRev = async (top, commit) => {
  const result = await runGit(['rev-parse', '--short', commit], top);
  return result.status === 0 ? result.stdout.trim() : commit.slice(0, 7);
};

const currentBranch = async (top) => {
  const root = worktreeRoot(top);
  if (root) return branchOf(root);
  const args = ['rev-parse', '--abbrev-ref', 'HEAD'];
  const result = await runGit(args, top);
  if (result.status !== 0) return '';
  const name = result.stdout.trim();
  return name === 'HEAD' ? '' : name;
};

const parseUrl = (value) => {
  try {
    return new URL(value);
  } catch {
    return null;
  }
};

const repositoryUrl = (raw) => {
  let value = `${raw ?? ''}`.trim();
  if (!value) return '';
  const scp = /^(?:[^@/\s]+@)?([^:/\s]+):(.+)$/.exec(value);
  if (scp && !value.includes('://')) value = `https://${scp[1]}/${scp[2]}`;
  else if (value.startsWith('git+')) value = value.slice(4);
  const url = parseUrl(value);
  if (!url) return '';
  if (!['http:', 'https:', 'git:', 'ssh:'].includes(url.protocol)) return '';
  url.protocol = 'https:';
  url.username = '';
  url.password = '';
  if (url.port === '22') url.port = '';
  url.search = '';
  url.hash = '';
  url.pathname = url.pathname.replace(/\.git\/?$/i, '').replace(/\/$/, '');
  return url.toString().replace(/\/$/, '');
};

const worktreeSnapshot = (top, outputs, untracked, branch, repositoryUrl) => {
  const staged = itemsFromFiles(parseDiff(outputs[0]), 'staged');
  const unstaged = itemsFromFiles(parseDiff(outputs[1]), 'unstaged');
  const grouped = groupByPath(staged.concat(unstaged, untracked));
  const parsed = dropReviewItems([...grouped.values()].flat());
  return { top, parsed, branch, repositoryUrl };
};

const snapshotCommit = async (top, rev, files) => {
  const parsed = dropReviewItems(itemsFromFiles(files, 'commit'));
  const results = await Promise.all([shortRev(top, rev), currentBranch(top)]);
  const revShort = results[0];
  const branch = results[1];
  const repoUrl = repositoryUrl(remoteOrigin(top));
  return { top, parsed, rev, revShort, branch, repositoryUrl: repoUrl };
};

function* commitDiff(commit, paths) {
  const parent = yield command(['rev-parse', '--verify', `${commit}^`]);
  const result = yield command(commitDiffArgs(commit, parent, paths));
  return parseDiff(requireOk(result).stdout);
}

const worktreeCommands = (paths) => [
  diffArgs(['--cached'], paths),
  diffArgs(['--ours'], paths),
  untrackedArgs(paths),
];

const gitView = async (top, paths, signal) => {
  const commands = worktreeCommands(paths);
  const running = commands.map((args) => runGit(args, top, { signal }));
  const results = await Promise.all(running);
  const outputs = results.map((result) => requireOk(result).stdout);
  return {
    staged: outputs[0],
    work: outputs[1],
    untracked: namesFromLs(outputs[2]),
  };
};

const worktreeView = async (top, paths, signal) => {
  // status -vv prints every diff and ignores the pathspec
  if (paths.length) return gitView(top, paths, signal);
  const extra = { signal, env: STATUS_ENV };
  const result = await runGit(STATUS_ARGS, top, extra);
  if (result.status !== 0) return gitView(top, paths, signal);
  const parsed = parseStatus(result.stdout);
  if (!parsed) return gitView(top, paths, signal);
  return parsed;
};

const readSnapshot = async (cwd, paths, options) => {
  const { commit: rev, signal } = options;
  const top = await toplevel(cwd, signal);
  if (rev) {
    const files = await runSteps(commitDiff(rev, paths), top, signal);
    return snapshotCommit(top, rev, files);
  }
  const view = await worktreeView(top, paths, signal);
  const results = await Promise.all([
    untrackedItems(top, view.untracked),
    currentBranch(top),
  ]);
  const untracked = results[0];
  const branch = results[1];
  const repoUrl = repositoryUrl(remoteOrigin(top));
  const outputs = [view.staged, view.work];
  return worktreeSnapshot(top, outputs, untracked, branch, repoUrl);
};

const runApply = (cwd, input, flags) => {
  const args = ['apply', ...flags, '--whitespace=nowarn', '-'];
  return runGit(args, cwd, { input });
};

const applyPatch = async (cwd, input, flags) => {
  requireOk(await runApply(cwd, input, flags), 'apply failed');
};

const gitOk = async (args, top) => requireOk(await runGit(args, top));

const addItem = async (top, item) => {
  if (item.origin === 'staged' || item.origin === 'commit') return;
  if (item.origin === 'untracked' || item.file.isBinary) {
    await gitOk(['add', '--', item.file.newPath], top);
    return;
  }
  await applyPatch(top, item.patchAdd, ['--cached']);
};

const unstageItem = async (top, item) => {
  if (item.origin !== 'staged') return;
  if (item.file.isBinary) {
    // Works before the first commit too, where restore has no HEAD to read
    await gitOk(['reset', '-q', '--', itemPath(item)], top);
    return;
  }
  await applyPatch(top, item.patchAdd, ['--reverse', '--cached']);
};

const revertOnePath = async (top, rel, items) => {
  const origins = new Set(items.map((item) => item.origin));
  const isNew = items.some((item) => item.file?.isNew);
  if (isNew && origins.has('staged')) {
    await gitOk(['rm', '-f', '--', rel], top);
    return;
  }
  const onlyUntracked = origins.size === 1 && origins.has('untracked');
  if (isNew || onlyUntracked) return void fs.unlinkSync(path.join(top, rel));
  const args = ['restore', '-s', 'HEAD', '--worktree', '--staged', '--', rel];
  await gitOk(args, top);
};

const revertItem = async (top, item) => {
  const rel = itemPath(item);
  if (item.origin === 'untracked') {
    return void fs.unlinkSync(path.join(top, rel));
  }
  if (item.file.isBinary) {
    const staged = ['-s', 'HEAD', '--staged'];
    const source = item.origin === 'staged' ? staged : [];
    await gitOk(['restore', ...source, '--worktree', '--', rel], top);
    return;
  }
  if (item.origin === 'unstaged') {
    await applyPatch(top, item.patchRevert, ['--reverse']);
    return;
  }
  await applyPatch(top, item.patchRevert, ['--reverse', '--cached']);
  // The index is reverted by now. A worktree that has moved on keeps its text.
  const result = await runApply(top, item.patchRevert, ['--reverse']);
  if (result.status !== PATCH_REJECTED) requireOk(result, 'apply failed');
};

const isExecutable = async (abs) => {
  try {
    const stat = await fs.promises.stat(abs);
    return (stat.mode & 0o111) !== 0;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return false;
  }
};

const indexMode = async (top, rel) => {
  const result = await gitOk(['ls-files', '--stage', '--', rel], top);
  const line = result.stdout.trim();
  if (line) return line.split(' ')[0];
  const executable = await isExecutable(path.join(top, rel));
  return executable ? '100755' : '100644';
};

const writeIndex = async (top, rel, input) => {
  const hashArgs = ['hash-object', '-w', `--path=${rel}`, '--stdin'];
  const hashed = await runGit(hashArgs, top, { input });
  const sha = requireOk(hashed, 'hash-object failed').stdout.trim();
  const mode = await indexMode(top, rel);
  const args = ['update-index', '--add', '--cacheinfo', mode, sha, rel];
  requireOk(await runGit(args, top), 'update-index failed');
};

const readIfPresent = async (abs) => {
  try {
    return await fs.promises.readFile(abs, 'utf8');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return null;
  }
};

const editStaged = async (top, rel, abs, item, text) => {
  const shown = await runGit(['show', `:${rel}`], top);
  const source = requireOk(shown, 'show failed').stdout;
  const next = replaceBlockAdds(source, item.hunk, item.blockId, text);
  await writeIndex(top, rel, next);
  const work = await readIfPresent(abs);
  if (work === null || work === source) await fs.promises.writeFile(abs, next);
};

const editWorktree = async (abs, item, text) => {
  const source = await fs.promises.readFile(abs, 'utf8');
  const next = replaceBlockAdds(source, item.hunk, item.blockId, text);
  if (next !== source) await fs.promises.writeFile(abs, next);
};

const editItem = async (top, item, text) => {
  if (isReadOnlyOrigin(item.origin)) return;
  const rel = itemPath(item);
  if (!rel || !item.hunk) return;
  const abs = path.join(top, rel);
  if (item.origin === 'staged') await editStaged(top, rel, abs, item, text);
  else await editWorktree(abs, item, text);
};

const writeFile = async (top, rel, text) => {
  if (!rel) return;
  const abs = path.join(top, rel);
  await fs.promises.mkdir(path.dirname(abs), { recursive: true });
  await fs.promises.writeFile(abs, text);
};

const stagePath = async (top, rel) => {
  if (rel) await gitOk(['add', '--', rel], top);
};

// Whole hunks: counting lines needs neither blocks nor their patches
const hunkItems = (files) =>
  files.flatMap((file) => file.hunks.map((hunk) => ({ hunk })));

const sumDelta = (items) => {
  let added = 0;
  let removed = 0;
  for (const item of items) {
    const delta = lineDelta(item);
    added += delta.added;
    removed += delta.removed;
  }
  return { added, removed };
};

const diffCounts = async (top, paths = []) => {
  const view = await worktreeView(top, paths);
  const staged = sumDelta(hunkItems(parseDiff(view.staged)));
  const open = sumDelta(hunkItems(parseDiff(view.work)));
  const untracked = sumDelta(await untrackedItems(top, view.untracked));
  return {
    stagedAdded: staged.added,
    unstagedAdded: open.added + untracked.added,
    stagedRemoved: staged.removed,
    unstagedRemoved: open.removed,
  };
};

module.exports = {
  requireOk,
  runGit,
  command,
  gitOp,
  pathArgs,
  listScopeFiles,
  gitText,
  worktreeText,
  indexedText,
  fileText,
  readDepSides,
  toplevel,
  resolveRev,
  currentBranch,
  readSnapshot,
  gitOk,
  addItem,
  unstageItem,
  revertOnePath,
  revertItem,
  writeIndex,
  editItem,
  writeFile,
  stagePath,
  diffCounts,
};

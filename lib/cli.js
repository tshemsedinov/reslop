'use strict';

const path = require('node:path');

const { exists } = require('metautil');

const { errorMessage } = require('./common/utilities.js');
const { createGitRepo } = require('./git/git.js');
const source = require('./source/source.js');
const { remoteKind, selectChangeSource, createLoadedSource } = source;
const { capabilitiesFor, attachCapabilities } = source;
const { Session } = require('./session/session.js');
const { hasNotes } = require('./review/review.js');
const { runCapture } = require('./report/run.js');
const { workspaceFromArgs } = require('./dashboard/workspace.js');
const { expandWorkspace } = require('./dashboard/worktrees.js');
const PKG = require('../package.json');

const HEX_REV = /^[0-9a-f]{4,40}$/i;
const HEAD_REV = /^HEAD([~^].*)?$/i;
const RANGE_REV = /[~^]/;
const VERSION = PKG.version;

const USAGE =
  'Usage: reslop [-r] [-v] [path | commit | pr-url | mr-url | issue-url]';

const fail = (stderr, reason) => {
  stderr.write(`reslop: ${errorMessage(reason)}\n`);
  return 1;
};

const parseArgv = (argv) => {
  const paths = [];
  let readOnly = false;
  let version = false;
  for (const arg of argv) {
    if (arg === '-r') readOnly = true;
    else if (arg === '-v') version = true;
    else if (arg.startsWith('-')) throw new Error(`unknown option ${arg}`);
    else paths.push(arg);
  }
  return { paths, readOnly, version };
};

const looksLikeRev = (spec) => {
  const hex = HEX_REV.test(spec);
  const head = HEAD_REV.test(spec);
  const range = RANGE_REV.test(spec);
  return hex || head || range;
};

const isLocalPath = async (cwd, spec) =>
  Boolean(spec) && exists(path.resolve(cwd, spec));

// A path that exists here wins over a url of the same shape: node.js/lib/a.js
// also reads as a project on the host node.js
const selectSource = async (cwd, paths) => {
  const isLocal = await isLocalPath(cwd, paths[0]);
  return isLocal ? { kind: 'local', paths } : selectChangeSource(paths);
};

const resolveScope = async (cwd, paths, repo) => {
  if (!paths.length) return { rev: null, paths };
  const first = paths[0];
  if (await isLocalPath(cwd, first)) return { rev: null, paths };
  const rev = await repo.resolveRev(cwd, first);
  if (rev) {
    if (paths.length > 1) throw new Error('use a commit or a path, not both');
    return { rev, paths: [] };
  }
  if (looksLikeRev(first)) throw new Error(`bad revision ${first}`);
  return { rev: null, paths };
};

const localOptions = async (deps, args, selected, cwd) => {
  const rawRepo = deps.repo ?? createGitRepo();
  const found = workspaceFromArgs(cwd, selected.paths);
  if (found) {
    const capabilities = capabilitiesFor('local', { readOnly: args.readOnly });
    return {
      cwd: found.root,
      repo: attachCapabilities(rawRepo, capabilities),
      paths: [],
      rev: null,
      capabilities,
      startPane: 'repos',
      workspace: await expandWorkspace(found),
      repoName: path.basename(found.root),
    };
  }
  const scope = await resolveScope(cwd, selected.paths, rawRepo);
  const kind = scope.rev ? 'commit' : 'local';
  const capabilities = capabilitiesFor(kind, { readOnly: args.readOnly });
  const direct = scope.rev || scope.paths.length;
  return {
    repo: attachCapabilities(rawRepo, capabilities),
    paths: scope.paths,
    rev: scope.rev,
    capabilities,
    startPane: direct ? 'files' : 'dashboard',
  };
};

const remoteRepo = (deps, selected, env, cwd) => {
  if (deps.repo) return deps.repo;
  const remote = remoteKind(selected);
  const loader = deps[remote.option] ?? remote.load;
  const token = remote.token(env);
  const loadRemote = async (_cwd, _paths, options = {}) => {
    const target = remote.target(selected);
    const paths = selected.paths;
    const fetch = deps.fetch;
    const signal = options.signal;
    const request = { cwd, paths, token, fetch, signal };
    const loaded = await loader(target, request);
    const items = loaded.items ?? [];
    return { ...loaded, items: [...items] };
  };
  return createLoadedSource({ items: [] }, selected.kind, {
    load: loadRemote,
  });
};

const remoteOptions = (deps, args, selected, cwd, env) => ({
  repo: remoteRepo(deps, selected, env, cwd),
  paths: selected.paths,
  capabilities: capabilitiesFor(selected.kind, { readOnly: args.readOnly }),
});

const loadSession = async (proc, deps, args) => {
  const env = proc.env ?? {};
  const cwd = deps.cwd ?? proc.cwd();
  const selected = await selectSource(cwd, args.paths);
  const kind = remoteKind(selected);
  const sourceOptions = kind ? remoteOptions : localOptions;
  const extra = await sourceOptions(deps, args, selected, cwd, env);
  const session = new Session({
    cwd,
    stdin: proc.stdin,
    stdout: proc.stdout,
    color: proc.stdout.isTTY === true && !env.NO_COLOR,
    startPane: 'files',
    readOnly: args.readOnly,
    audit: true,
    ...extra,
  });
  if (session.pane !== 'repos') await session.ensureRepo();
  return session;
};

const runUi = async (session, proc) => {
  const code = await session.startUi();
  if (session.loadError) return fail(proc.stderr, session.loadError);
  if (session.emptyReview) proc.stdout.write('nothing to review\n');
  return code;
};

const run = async (proc, deps = {}) => {
  const argv = proc.argv.slice(2);
  if (argv[0] === 't') return runCapture(proc, deps);
  const stdout = proc.stdout;
  const stderr = proc.stderr;
  let args = null;
  try {
    args = parseArgv(argv);
  } catch (error) {
    fail(stderr, error);
    stderr.write(`${USAGE}\n`);
  }
  if (!args) return 1;
  if (args.version) {
    stdout.write(`${VERSION}\n`);
    return 0;
  }
  let session = null;
  try {
    session = await loadSession(proc, deps, args);
  } catch (error) {
    fail(stderr, error);
  }
  if (!session) return 1;
  const tty = proc.stdin.isTTY === true && stdout.isTTY === true;
  if (tty) return runUi(session, proc);
  if (session.pane === 'repos') {
    stderr.write('reslop: interactive terminal required\n');
    return 1;
  }
  try {
    await session.loadReady();
  } catch (error) {
    return fail(stderr, error);
  }
  const noted = session.notes ? hasNotes(session.notes) : false;
  if (!session.items.length && !noted) {
    stdout.write('nothing to review\n');
    return 0;
  }
  stderr.write('reslop: interactive terminal required\n');
  return 1;
};

module.exports = {
  errorMessage,
  parseArgv,
  resolveScope,
  loadSession,
  run,
};

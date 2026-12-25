'use strict';

const fs = require('node:fs');
const path = require('node:path');

const { readText } = require('../common/utilities.js');

const GITDIR_PREFIX = 'gitdir:';

const HEAD_REF = 'ref: refs/heads/';

const statOf = (file) => {
  try {
    return fs.statSync(file);
  } catch {
    return null;
  }
};

const readFirstLine = (file) => readText(file).split('\n')[0];

// A linked worktree keeps `.git` as a file that points into the main one
const gitDirOf = (dot) => {
  const line = readFirstLine(dot).trim();
  if (!line.startsWith(GITDIR_PREFIX)) return '';
  const raw = line.slice(GITDIR_PREFIX.length).trim();
  if (!raw) return '';
  return path.resolve(path.dirname(dot), raw);
};

const commonGitDir = (gitDir) => {
  const raw = readFirstLine(path.join(gitDir, 'commondir')).trim();
  if (!raw) return gitDir;
  return path.resolve(gitDir, raw);
};

// The directory with HEAD and the index, and the one with refs and objects
const resolveGitDirs = (root) => {
  const dot = path.join(path.resolve(root), '.git');
  const stat = statOf(dot);
  if (!stat) return null;
  if (stat.isDirectory()) return { gitDir: dot, commonDir: dot, linked: false };
  const gitDir = stat.isFile() ? gitDirOf(dot) : '';
  if (!gitDir) return null;
  return { gitDir, commonDir: commonGitDir(gitDir), linked: true };
};

const isWorktreeRoot = (dir) => {
  const dirs = resolveGitDirs(dir);
  if (!dirs) return false;
  try {
    const head = path.join(dirs.gitDir, 'HEAD');
    const objects = path.join(dirs.commonDir, 'objects');
    const refs = path.join(dirs.commonDir, 'refs');
    return (
      fs.statSync(head).isFile() &&
      fs.statSync(objects).isDirectory() &&
      fs.statSync(refs).isDirectory()
    );
  } catch {
    return false;
  }
};

// The worktree that contains `start`, without asking git. A linked checkout
// is the directory whose `.git` file points at the common repository.
const worktreeRoot = (start) => {
  let dir = path.resolve(start);
  const stat = statOf(dir);
  if (!stat) return '';
  if (!stat.isDirectory()) dir = path.dirname(dir);
  for (;;) {
    if (isWorktreeRoot(dir)) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return '';
    dir = parent;
  }
};

// Empty when HEAD is detached
const branchOf = (top) => {
  const dirs = resolveGitDirs(top);
  if (!dirs) return '';
  const line = readFirstLine(path.join(dirs.gitDir, 'HEAD')).trim();
  if (!line.startsWith(HEAD_REF)) return '';
  return line.slice(HEAD_REF.length);
};

const originUrl = (text) => {
  let section = '';
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
      section = trimmed.slice(1, -1).trim();
      continue;
    }
    if (section !== 'remote "origin"') continue;
    const eq = trimmed.indexOf('=');
    if (eq < 0) continue;
    if (trimmed.slice(0, eq).trim() !== 'url') continue;
    return trimmed.slice(eq + 1).trim();
  }
  return '';
};

const remoteOrigin = (top) => {
  const dirs = resolveGitDirs(top);
  if (!dirs) return '';
  return originUrl(readText(path.join(dirs.commonDir, 'config')));
};

const gitDirPath = (top) => {
  const dirs = resolveGitDirs(top);
  return dirs ? dirs.gitDir : '';
};

module.exports = {
  statOf,
  resolveGitDirs,
  worktreeRoot,
  branchOf,
  remoteOrigin,
  gitDirPath,
};

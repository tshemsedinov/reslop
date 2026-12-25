'use strict';

const path = require('node:path');

const { posixRel } = require('../common/files.js');
const linked = require('../git/linked.js');
const { listWorktrees, dirKey } = linked;
const { statOf, resolveGitDirs } = require('../git/local.js');
const { workspaceAt } = require('./workspace.js');
const { cmpEn, relInside } = require('../common/utilities.js');

const HEAD_LENGTH = 7;
const UNSAFE_NAME = /[\\/:*?"<>|\s]+/g;

const isDir = (dir) => statOf(dir)?.isDirectory() === true;

// Inside the folder a worktree is named by its directory, outside by its path
const nameOf = (root, dir, taken) => {
  const rel = relInside(root, dir);
  const plain = rel ? posixRel(rel) : path.basename(dir);
  return taken.has(plain) ? dir : plain;
};

const plainRow = (repo) => ({
  name: repo.name,
  dir: repo.dir,
  group: repo.name,
  main: true,
  linked: false,
  branch: '',
  head: '',
  detached: false,
  locked: false,
  scoped: repo.scoped === true,
});

const entryRow = (root, entry, taken) => {
  const name = nameOf(root, entry.path, taken);
  return {
    name,
    dir: entry.path,
    group: name,
    main: entry.main,
    linked: !entry.main,
    branch: entry.branch,
    head: entry.head.slice(0, HEAD_LENGTH),
    detached: entry.detached,
    locked: entry.locked,
    scoped: false,
  };
};

const usable = (entry) => !entry.bare && !entry.prunable && isDir(entry.path);

const inOrder = (entries) => {
  const main = entries.filter((entry) => entry.main);
  const rest = entries.filter((entry) => !entry.main);
  const dirName = (entry) => path.basename(entry.path);
  rest.sort((a, b) => cmpEn(dirName(a), dirName(b)));
  return main.concat(rest);
};

// The repositories of the folder with all their worktrees, one group each:
// the main worktree first and the linked ones after it
const expandWorkspace = async (info) => {
  if (info.mono) return { ...info, repos: info.repos.map(plainRow) };
  const seen = new Set();
  const taken = new Set();
  const repos = [];
  const lists = await Promise.all(
    info.repos.map((repo) => listWorktrees(repo.dir)),
  );
  // Git reports real paths; a directory that was found keeps the path it
  // was found by, which may go through a link
  const found = new Map(info.repos.map((repo) => [dirKey(repo.dir), repo.dir]));
  for (let index = 0; index < info.repos.length; index++) {
    const repo = info.repos[index];
    if (seen.has(dirKey(repo.dir))) continue;
    const rows = inOrder(lists[index].filter(usable));
    if (!rows.length) {
      seen.add(dirKey(repo.dir));
      taken.add(repo.name);
      repos.push(plainRow(repo));
      continue;
    }
    let group = '';
    for (const entry of rows) {
      seen.add(dirKey(entry.path));
      const where = found.get(dirKey(entry.path)) ?? entry.path;
      const row = entryRow(info.root, { ...entry, path: where }, taken);
      group ||= row.name;
      taken.add(row.name);
      repos.push({ ...row, group });
    }
  }
  return { ...info, repos };
};

// A folder of repositories, or the worktrees of one repository. Those are asked
// of any worktree that is left: the first one may be gone
const readWorkspace = async (info, rows = []) => {
  if (info.derived) {
    const row = rows.find((it) => isDir(it.dir));
    const seed = row ? [{ name: row.name, dir: row.dir }] : info.repos;
    return expandWorkspace({ ...info, repos: seed });
  }
  const found = workspaceAt(info.root);
  if (!found) return { ...info, repos: [] };
  return expandWorkspace(found);
};

const worktreesOf = (top) => ({
  root: top,
  repos: [{ name: path.basename(top), dir: top }],
  derived: true,
});

// What the watcher of the folder needs of a worktree besides the folder:
// its git directory and, outside of the folder, its files
const watchedBy = (root, row) => {
  const key = dirKey(row.dir);
  const paths = relInside(root, key) ? [] : [key];
  const dirs = resolveGitDirs(key);
  if (dirs) paths.push(dirKey(dirs.gitDir));
  return paths;
};

// A new worktree is a sibling of the main one: `app` and `app-feature`
const worktreeTarget = (main, branch) => {
  const slug = `${branch}`.trim().replace(UNSAFE_NAME, '-');
  const base = path.basename(main.dir);
  return path.join(path.dirname(main.dir), `${base}-${slug}`);
};

module.exports = {
  expandWorkspace,
  readWorkspace,
  worktreesOf,
  watchedBy,
  worktreeTarget,
};

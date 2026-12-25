'use strict';

const fs = require('node:fs');
const path = require('node:path');

const { listDir } = require('../common/utilities.js');
const { executable } = require('./registry.js');

// The names in a PATH directory, read again only when it changes, as an
// install does
const LISTINGS = new Map();

// A file added in the tick of the directory time does not change that time,
// so a listing read that close to it can be stale. FAT counts in 2 seconds.
const LISTING_SETTLE_MS = 2000;

const pathDirs = (env) => {
  const raw = env.PATH ?? env.Path ?? '';
  return raw.split(path.delimiter).filter(Boolean);
};

const winNames = (name, env) => {
  const ext = env.PATHEXT || '.EXE;.CMD;.BAT;.COM';
  const upper = name.toUpperCase();
  const names = [];
  for (const item of ext.split(';').filter(Boolean)) {
    const suffix = item.startsWith('.') ? item : `.${item}`;
    if (upper.endsWith(suffix.toUpperCase())) return [name];
    names.push(`${name}${suffix}`);
  }
  names.push(name);
  return names;
};

const binNames = (name, env, platform) => {
  const isWindows = platform === 'win32';
  return isWindows ? winNames(name, env) : [name];
};

const realNames = (dir) => {
  const names = new Map();
  for (const name of listDir(dir)) names.set(name.toLowerCase(), name);
  return names;
};

const dirNames = (dir) => {
  const time = fs.statSync(dir, { throwIfNoEntry: false })?.mtimeMs ?? 0;
  const kept = LISTINGS.get(dir);
  const isSettled = kept && kept.readAt - time > LISTING_SETTLE_MS;
  if (isSettled && kept.time === time) return kept.names;
  const names = realNames(dir);
  LISTINGS.set(dir, { time, readAt: Date.now(), names });
  return names;
};

// Only names a directory holds are checked: a check of every name and
// extension in every PATH directory is slow on Windows
class PathLookup {
  constructor(env, platform = process.platform) {
    this.env = env;
    this.platform = platform;
    this.listings = new Map();
  }

  names(dir) {
    let names = this.listings.get(dir);
    if (!names) {
      names = dirNames(dir);
      this.listings.set(dir, names);
    }
    return names;
  }

  find(dirs, name) {
    for (const dir of dirs) {
      const names = this.names(dir);
      const isWindows = this.platform === 'win32';
      for (const file of binNames(name, this.env, this.platform)) {
        const real = names.get(file.toLowerCase());
        if (!real) continue;
        const full = path.join(dir, isWindows ? real : file);
        if (executable(full)) return full;
      }
    }
    return '';
  }

  findBin(name) {
    return this.find(pathDirs(this.env), name);
  }
}

const findBin = (name, env = process.env, platform = process.platform) => {
  const lookup = new PathLookup(env, platform);
  return lookup.findBin(name);
};

module.exports = { PathLookup, pathDirs, findBin };

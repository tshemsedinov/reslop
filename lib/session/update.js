'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { isHashObject } = require('metautil');

const utilities = require('../common/utilities.js');
const { readJson, parseVersion, cmpVersion, oneLine, asText } = utilities;
const processPart = require('../common/process.js');
const { INSTALL_MS, npmBin, npmOpts, runProc } = processPart;
const PKG = require('../../package.json');

const PKG_NAME = PKG.name;
const PKG_VERSION = PKG.version;
const PKG_DIR = path.resolve(__dirname, '../..');
const CHECK_INTERVAL_MS = 12 * 60 * 60 * 1000;
const FETCH_MS = 8000;
const REGISTRY = 'https://registry.npmjs.org';

const RELEASE = /^\d+\.\d+\.\d+$/;
const NO_TARGETS = { compatible: '', major: '' };

const isNpmInstall = (pkgDir) =>
  path.basename(path.dirname(pkgDir)) === 'node_modules';

const cacheFile = (env = process.env) => {
  if (env.XDG_CACHE_HOME) {
    return path.join(env.XDG_CACHE_HOME, 'reslop', 'update.json');
  }
  if (process.platform === 'win32') {
    const local =
      env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    return path.join(local, 'reslop', 'update.json');
  }
  return path.join(os.homedir(), '.cache', 'reslop', 'update.json');
};

const readCache = (file) => {
  const data = readJson(file);
  if (!isHashObject(data)) {
    return { checkedAt: 0, compatible: '', major: '', skipped: '' };
  }
  const checkedAt = parseInt(data.checkedAt, 10) || 0;
  const compatible = asText(data.compatible);
  const latest = asText(data.latest);
  const major = asText(data.major) || latest;
  const handled = asText(data.handled);
  const skipped = asText(data.skipped) || handled;
  return { checkedAt, compatible, major, skipped };
};

const writeCache = (file, data) => {
  const { checkedAt, compatible, major, skipped } = data;
  const body = JSON.stringify({ checkedAt, compatible, major, skipped });
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${body}\n`);
  } catch {
    // ignore cache write errors
  }
};

const isFresh = (cache, now, interval = CHECK_INTERVAL_MS) => {
  if (!cache.checkedAt || now < cache.checkedAt) return false;
  return now - cache.checkedAt < interval;
};

const listVersions = (data) => {
  if (!data || typeof data !== 'object') return [];
  const names = [];
  if (isHashObject(data.versions)) names.push(...Object.keys(data.versions));
  const tags = data['dist-tags'];
  if (tags && typeof tags.latest === 'string') names.push(tags.latest);
  if (typeof data.version === 'string') names.push(data.version);
  return [...new Set(names)].filter((name) => RELEASE.test(name));
};

const newer = (best, name) => {
  if (!best) return name;
  return cmpVersion(parseVersion(name), parseVersion(best)) > 0 ? name : best;
};

const pickTargets = (current, names) => {
  const from = parseVersion(current);
  if (!from) return NO_TARGETS;
  let compatible = '';
  let major = '';
  for (const name of names) {
    const ver = parseVersion(name);
    if (cmpVersion(ver, from) <= 0) continue;
    if (ver.major === from.major) compatible = newer(compatible, name);
    else if (ver.major > from.major) major = newer(major, name);
  }
  return { compatible, major };
};

const planUpdate = (current, targets) => {
  const from = parseVersion(current);
  if (!from) return { action: 'none' };
  const { compatible, major, skipped } = targets;
  const compatVer = parseVersion(compatible);
  if (compatVer && compatVer.major === from.major) {
    if (cmpVersion(compatVer, from) > 0) {
      return { action: 'install', current, latest: compatible };
    }
  }
  const majorVer = parseVersion(major);
  if (!majorVer || majorVer.major <= from.major) return { action: 'none' };
  const skipVer = parseVersion(skipped);
  if (skipVer && cmpVersion(majorVer, skipVer) <= 0) return { action: 'none' };
  return { action: 'confirm', current, latest: major };
};

const isEnabled = (options) => {
  if (typeof options.enabled === 'boolean') return options.enabled;
  return isNpmInstall(options.pkgDir ?? PKG_DIR);
};

const fetchTargets = async (current, options) => {
  const fetchImpl = options.fetch ?? globalThis.fetch;
  if (typeof fetchImpl !== 'function') return NO_TARGETS;
  const url = `${REGISTRY}/${encodeURIComponent(PKG_NAME)}`;
  const headers = { accept: 'application/json' };
  const signal = options.signal ?? AbortSignal.timeout(FETCH_MS);
  const response = await fetchImpl(url, { headers, signal });
  if (!response || !response.ok) return NO_TARGETS;
  const data = await response.json();
  return pickTargets(current, listVersions(data));
};

const installUpdate = async (version, options = {}) => {
  if (typeof options.install === 'function') {
    await options.install(version);
    return;
  }
  const timeout = options.timeout ?? INSTALL_MS;
  const args = ['install', '-g', `${PKG_NAME}@${version}`];
  const result = await runProc(npmBin(), args, npmOpts({ timeout }));
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(oneLine(result.stderr, 'npm install failed'));
  }
};

const markSkipped = (skipped, options = {}) => {
  const file = options.cacheFile ?? cacheFile(options.env);
  writeCache(file, { ...readCache(file), skipped });
};

const checkUpdate = async (options = {}) => {
  if (!isEnabled(options)) return { action: 'skip' };
  const checkedAt = Date.now();
  const current = options.current ?? PKG_VERSION;
  const file = options.cacheFile ?? cacheFile(options.env);
  const cache = readCache(file);
  if (isFresh(cache, checkedAt, options.interval)) {
    const plan = planUpdate(current, cache);
    return plan.action === 'install' ? { action: 'none' } : plan;
  }
  let targets = NO_TARGETS;
  try {
    targets = await fetchTargets(current, options);
  } catch {
    // ignore registry errors
  }
  if (!targets.compatible && !targets.major) {
    writeCache(file, { ...cache, checkedAt });
    return { action: 'none' };
  }
  const next = { ...cache, checkedAt, ...targets };
  writeCache(file, next);
  return planUpdate(current, next);
};

class UpdateCoordinator {
  constructor(ui) {
    this.ui = ui;
    this.reset();
  }

  get opts() {
    const value = this.ui.updateOpts;
    if (!value || value === true) return {};
    return value;
  }

  reset() {
    this.offer = false;
    this.from = '';
    this.to = '';
    this.checkPromise = null;
    this.installPromise = null;
  }

  maybePrompt() {
    const { ui } = this;
    if (!this.offer || !ui.loader.didLoad) return;
    // These take typing without a mode of their own, and a typed "y" would
    // answer the prompt. The next load asks again.
    const typing = ui.nav.pane === 'agents' || ui.composer.tasks.planOpen;
    if (ui.mode === 'review' && !typing) ui.mode = 'confirmUpdate';
  }

  async install(version) {
    const { ui } = this;
    ui.status = 'updating reslop';
    ui.progressFrame = 0;
    ui.progress.start('install');
    ui.paint();
    let ok = false;
    try {
      await installUpdate(version, this.opts);
      ok = true;
    } catch {
      // ignore install errors
    }
    ui.progress.stop('install');
    if (ui.done || !ui.uiOpen) return;
    ui.status = ok ? 'updated' : 'update failed';
    ui.paint();
  }

  accept() {
    this.ui.mode = 'review';
    this.offer = false;
    this.installPromise = this.install(this.to);
  }

  decline() {
    this.ui.mode = 'review';
    this.offer = false;
    this.ui.status = '';
    markSkipped(this.to, this.opts);
  }

  async check() {
    let plan = null;
    try {
      plan = await checkUpdate(this.opts);
    } catch {
      // update check failed
    }
    if (!plan || this.ui.done) return;
    if (plan.action === 'install') {
      this.installPromise = this.install(plan.latest);
      await this.installPromise;
      return;
    }
    if (plan.action !== 'confirm') return;
    this.from = plan.current;
    this.to = plan.latest;
    this.offer = true;
    this.maybePrompt();
    this.ui.paint();
  }

  open() {
    if (this.ui.updateOpts === false) return Promise.resolve();
    if (!this.checkPromise) this.checkPromise = this.check();
    return this.checkPromise;
  }
}

module.exports = {
  CHECK_INTERVAL_MS,
  isNpmInstall,
  cacheFile,
  readCache,
  writeCache,
  isFresh,
  planUpdate,
  markSkipped,
  checkUpdate,
  UpdateCoordinator,
};

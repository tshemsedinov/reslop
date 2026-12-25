'use strict';

const fs = require('node:fs');
const path = require('node:path');

const { isHashObject } = require('metautil');

const utilities = require('../common/utilities.js');
const { withNewline, listDir, readJson } = utilities;
const { pad2, withNotice, readText, listOf } = utilities;
const { LOG_DIR } = require('../common/files.js');
const { logText, nextLogFile } = require('../runs/logs.js');
const { choiceOf } = require('../agents/models.js');
const { planPath, readPrefs, writePrefs, writeStored } = require('./prefs.js');

const RUN_KEEP = 40;

const OUTPUT_KEEP = 100000;

const RUNS_FILE = '.runs';

const SESSIONS_FILE = '.sessions';

const AGENT_JSON = /-agent-\d+\.json$/;

const exitLabel = (status) => {
  if (status === null || status === undefined || status === '') {
    return 'stopped';
  }
  return `exit ${status}`;
};

const elapsedSeconds = (job, now = Date.now()) => {
  const start = Number(job && job.startedAt) || 0;
  if (!start) return 0;
  const end = job.status === 'running' ? now : Number(job.endedAt) || now;
  return Math.max(0, Math.floor((end - start) / 1000));
};

const elapsedLabel = (job, now = Date.now()) => {
  const start = Number(job && job.startedAt) || 0;
  if (!start) return '';
  const sec = elapsedSeconds(job, now);
  const hours = Math.floor(sec / 3600);
  const mins = Math.floor((sec % 3600) / 60);
  const secs = pad2(sec % 60);
  if (hours) return `${hours}:${pad2(mins)}:${secs}`;
  return `${mins}:${secs}`;
};

const textOf = (value, fallback = '') => `${value ?? fallback}`;

const countOf = (value) => {
  const raw = `${value ?? ''}`.replaceAll(',', '');
  const number = Number(raw);
  if (!Number.isFinite(number) || number < 0) return null;
  return Math.floor(number);
};

const countField = (value) => {
  if (value === undefined || value === null || value === '') return null;
  return countOf(value);
};

const restoredState = (item) => {
  if (item.running === true || item.status === 'running') {
    return { status: 'running', exit: null };
  }
  if (item.stopped === true || item.status === 'stopped') {
    return { status: 'stopped', exit: null };
  }
  if (typeof item.exit === 'number') {
    return { status: `exit ${item.exit}`, exit: item.exit };
  }
  const status = textOf(item.status);
  const exit = status.startsWith('exit ') ? Number(status.slice(5)) : NaN;
  if (Number.isFinite(exit)) return { status, exit };
  return { status: status || 'stopped', exit: null };
};

const outcome = (job) => {
  if (job.status === 'running') return { running: true };
  if (typeof job.exit === 'number') return { exit: job.exit };
  return { stopped: true };
};

const applyElapsed = (job, item) => {
  if (job.endedAt || !job.startedAt) return;
  const elapsed = Number(item.elapsed);
  if (!Number.isFinite(elapsed)) return;
  job.endedAt = job.startedAt + elapsed * 1000;
};

const readLog = (root, name) =>
  root && name ? readText(path.join(root, LOG_DIR, name)) : '';

const logNames = (root) => listDir(path.join(root, LOG_DIR));

const agentJsonNames = (root) => {
  const names = logNames(root).filter((name) => AGENT_JSON.test(name));
  return names.sort();
};

const jsonNameOf = (job) =>
  job.logName ? job.logName.replace(/\.log$/, '.json') : '';

const writeText = (file, text) => {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  } catch {
    // the log directory can be read-only
  }
};

const assignLog = (root, job) => {
  if (!root || job.logName) return;
  const when = Number(job.startedAt) || Date.now();
  try {
    const slot = nextLogFile(root, 'agent', new Date(when));
    job.logName = slot.name;
    job.rawName = slot.rawName;
  } catch {
    // the log directory can be unusable
  }
};

const stemOf = (name) => {
  const file = `${name ?? ''}`;
  if (file.endsWith('.log') || file.endsWith('.raw')) {
    return file.replace(/\.(?:log|raw)$/, '');
  }
  return file;
};

const writeJob = (root, job) => {
  if (!job.logName) return;
  const dir = path.join(root, LOG_DIR);
  const record = job.record();
  const json = `${JSON.stringify(record, null, 2)}\n`;
  writeText(path.join(dir, jsonNameOf(job)), json);
  if (job.held && !job.dirty) return;
  job.syncRaw();
  const plain = `${job.output ?? ''}`.slice(-OUTPUT_KEEP);
  const source = job.rawText ? job.rawText : plain;
  const clipped = `${source}`.slice(-OUTPUT_KEEP);
  writeText(path.join(dir, job.logName), logText(plain));
  writeText(path.join(dir, job.rawName), withNewline(clipped));
  job.held = true;
  job.dirty = false;
};

const readRunText = (root, job) => {
  const raw = readLog(root, job && job.rawName);
  if (raw) return raw;
  const log = readLog(root, job && job.logName);
  if (log) return log;
  return textOf(job && job.output);
};

const sessionKey = (job) => textOf(job.session) || stemOf(job.logName);

const orderedSessions = (jobs, id) => {
  const runs = jobs.filter((job) => sessionKey(job) === id);
  runs.sort((left, right) => {
    const at = (left.startedAt || 0) - (right.startedAt || 0);
    if (at) return at;
    return left.id - right.id;
  });
  return runs;
};

const runBlock = (root, job) => {
  const stem = stemOf(job.logName);
  const body = readRunText(root, job).replace(/\n$/, '');
  if (!stem) return body;
  if (!body) return stem;
  return `${stem}\n${body}`;
};

// Another reslop can run in the same repository, so only the oldest files
// over the limit go, whoever wrote them
const pruneAgent = (root, jobs) => {
  const keep = new Set(jobs.map(jsonNameOf));
  const dir = path.join(root, LOG_DIR);
  const names = agentJsonNames(root);
  for (const name of names.slice(0, -RUN_KEEP)) {
    if (keep.has(name)) continue;
    const stem = name.replace(/\.json$/, '');
    for (const suffix of ['.json', '.log', '.raw']) {
      fs.rmSync(path.join(dir, `${stem}${suffix}`), { force: true });
    }
  }
};

const byStart = (left, right) => {
  const start = (Number(left.startedAt) || 0) - (Number(right.startedAt) || 0);
  if (start) return start;
  return (Number(left.id) || 0) - (Number(right.id) || 0);
};

const readAgentItems = (root) => {
  const items = [];
  const dir = path.join(root, LOG_DIR);
  for (const name of agentJsonNames(root)) {
    const item = readJson(path.join(dir, name));
    if (isHashObject(item)) items.push(item);
  }
  items.sort(byStart);
  return items;
};

const legacyItems = (root) => {
  const planFile = planPath(root, RUNS_FILE);
  const items = readJson(planFile);
  const prefs = readPrefs(root);
  if (Array.isArray(items)) return { items, planFile, prefs };
  if (!Array.isArray(prefs.runs)) return null;
  return { items: prefs.runs, planFile: '', prefs };
};

const dropLegacy = (found, root) => {
  if (found.planFile) fs.rmSync(found.planFile, { force: true });
  if (found.prefs.runs) writePrefs(root, found.prefs);
};

const readSessions = (root) => {
  const saved = readJson(planPath(root, SESSIONS_FILE));
  return isHashObject(saved) ? saved : {};
};

const sessionEntry = (prev, job) => {
  const prior = isHashObject(prev) ? prev : {};
  const entry = { cli: job.cliId || prior.cli || '' };
  const name = stemOf(job.logName) || prior.name || '';
  const title = textOf(job.title) || textOf(prior.title);
  const startedAt = Number(job.startedAt) || Number(prior.startedAt) || 0;
  const files = typeof job.files === 'number' ? job.files : prior.files;
  const tokens = typeof job.tokens === 'number' ? job.tokens : prior.tokens;
  if (name) entry.name = name;
  if (title) entry.title = title;
  if (startedAt) entry.startedAt = startedAt;
  if (typeof files === 'number') entry.files = files;
  if (typeof tokens === 'number') entry.tokens = tokens;
  return entry;
};

const replacedStems = (jobs) => {
  const stems = new Set();
  for (const job of jobs) {
    const stem = stemOf(job.logName);
    const id = textOf(job.session);
    if (id && stem && id !== stem) stems.add(stem);
  }
  return stems;
};

const rememberSession = (rows, id, stem, at, title) => {
  const blank = { id, name: '', title: '', startedAt: 0 };
  const prev = rows.get(id) || blank;
  if (at >= prev.startedAt) {
    prev.startedAt = at;
    if (stem) prev.name = stem;
    if (title) prev.title = title;
  } else if (!prev.name && stem) {
    prev.name = stem;
  }
  if (!prev.title && title) prev.title = title;
  rows.set(id, prev);
};

const listSessions = (root, jobs, cliId) => {
  const saved = readSessions(root);
  const hidden = replacedStems(jobs);
  const rows = new Map();
  for (const id in saved) {
    const entry = saved[id];
    if (hidden.has(id)) continue;
    if (!isHashObject(entry) || entry.cli !== cliId) continue;
    const name = textOf(entry.name);
    const title = textOf(entry.title);
    const startedAt = Number(entry.startedAt) || 0;
    rows.set(id, { id, name, title, startedAt });
  }
  for (const job of jobs) {
    if (job.cliId !== cliId) continue;
    const id = sessionKey(job);
    if (!id) continue;
    const stem = stemOf(job.logName);
    const at = Number(job.startedAt) || 0;
    rememberSession(rows, id, stem, at, textOf(job.title));
  }
  const list = [...rows.values()];
  list.sort((left, right) => {
    const at = right.startedAt - left.startedAt;
    if (at) return at;
    return right.name.localeCompare(left.name);
  });
  return list;
};

const panelSessions = (root, jobs, cliId) => {
  const found = cliId ? listSessions(root, jobs, cliId) : [];
  const rows = [{ id: '', name: '<start new session>', fresh: true }];
  for (const session of found) {
    rows.push({
      id: session.id,
      name: session.title || session.name || session.id,
      session: true,
    });
  }
  return rows;
};

const runningJobs = (jobs, cliId) => {
  const runs = [];
  for (const job of jobs) {
    if (job.cliId !== cliId || job.status !== 'running') continue;
    runs.push(job);
  }
  return runs;
};

const liveRun = (job, progress) => {
  const stem = stemOf(job.logName);
  const id = sessionKey(job);
  const caption = job.title || stem || job.command || job.name;
  return {
    id,
    jobId: job.id,
    name: caption,
    status: job.status,
    elapsed: elapsedLabel(job),
    progress,
    command: caption,
  };
};

const withLiveRuns = (saved, running, progressOf) => {
  const rows = saved.slice();
  for (const job of running) {
    const id = sessionKey(job);
    if (!id) continue;
    const at = rows.findIndex((row) => row.id === id);
    if (at < 0) continue;
    rows[at] = liveRun(job, progressOf(job));
  }
  const pending = [];
  for (const job of running) {
    const shown = rows.some((row) => row.jobId === job.id);
    if (!shown) pending.push(job);
  }
  pending.sort((left, right) => right.id - left.id);
  if (!pending.length) return rows;
  const added = pending.map((job) => liveRun(job, progressOf(job)));
  return rows.slice(0, 1).concat(added, rows.slice(1));
};

const mergeSessions = (saved, jobs) => {
  const sessions = { ...saved };
  for (const job of jobs) {
    const stem = stemOf(job.logName);
    const id = textOf(job.session);
    const done = job.status !== 'running';
    const key = id || (done ? stem : '');
    if (!key) continue;
    if (id && stem && id !== stem) delete sessions[stem];
    sessions[key] = sessionEntry(sessions[key], job);
  }
  return sessions;
};

const saveRunFiles = (root, jobs) => {
  const kept = jobs.slice(-RUN_KEEP);
  for (const job of kept) {
    assignLog(root, job);
    writeJob(root, job);
  }
  pruneAgent(root, kept);
  const sessions = mergeSessions(readSessions(root), jobs);
  const file = planPath(root, SESSIONS_FILE);
  const keep = Object.keys(sessions).length > 0 || fs.existsSync(file);
  if (keep) writeStored(file, sessions);
  for (const job of jobs) job.listedSession = job.session;
  const prefs = readPrefs(root);
  if (prefs.runs) writePrefs(root, prefs);
};

const isRunning = (job) => job.status === 'running';

class AgentJob {
  constructor(fields) {
    this.id = fields.id;
    this.cliId = fields.cliId;
    this.name = fields.name;
    this.model = fields.model;
    this.choice = choiceOf(fields.choice ?? { model: fields.model });
    this.resume = textOf(fields.resume);
    this.command = fields.command;
    this.plan = fields.plan;
    this.task = textOf(fields.task);
    this.title = textOf(fields.title);
    this.action = fields.action;
    this.status = fields.status;
    this.exit = fields.exit;
    this.output = fields.output;
    this.session = textOf(fields.session);
    this.files = countField(fields.files);
    this.tokens = countField(fields.tokens);
    this.child = null;
    this.startedAt = fields.startedAt;
    this.endedAt = fields.endedAt;
    this.stopping = false;
    this.logName = textOf(fields.logName);
    this.rawName = textOf(fields.rawName);
    this.rawText = textOf(fields.rawText);
    this.held = fields.held === true;
    this.dirty = fields.dirty === true;
    this.loggedAt = 0;
    this.listedSession = '';
  }

  static launch(id, launch, model) {
    return new AgentJob({
      id,
      cliId: launch.id,
      name: launch.name,
      model,
      choice: launch.choice,
      resume: launch.session,
      command: launch.command,
      plan: launch.plan,
      task: launch.task,
      title: textOf(launch.title),
      action: launch.kind,
      status: 'running',
      exit: null,
      output: '',
      session: launch.session,
      startedAt: Date.now(),
      endedAt: 0,
      dirty: true,
    });
  }

  static restore(item, fallbackId) {
    const state = restoredState(item);
    const output = textOf(item.output);
    const job = new AgentJob({
      id: Number(item.id) || fallbackId,
      cliId: textOf(item.cliId),
      name: textOf(item.name),
      model: textOf(item.model),
      choice: item.choice,
      resume: item.resume,
      command: textOf(item.command),
      plan: textOf(item.plan),
      task: item.task,
      title: textOf(item.title),
      action: textOf(item.action, 'run'),
      status: state.status,
      exit: state.exit,
      output,
      logName: item.log,
      rawName: item.raw,
      held: !output,
      dirty: Boolean(output),
      session: item.session,
      files: item.files,
      tokens: item.tokens,
      startedAt: Number(item.startedAt) || 0,
      endedAt: Number(item.endedAt) || 0,
    });
    if (state.status !== 'running') applyElapsed(job, item);
    if (job.status !== 'running') return job;
    job.status = 'stopped';
    job.output = withNotice(job.output, 'interrupted');
    job.endedAt ||= job.startedAt || Date.now();
    return job;
  }

  // The session is known as soon as it opens, long before the run ends
  captureStats(given) {
    const { child } = this;
    const live = child && typeof child.stats === 'function';
    const stats = given ?? (live ? child.stats() : null);
    if (!stats) return;
    if (stats.session) this.session = stats.session;
    if (typeof stats.files === 'number') this.files = stats.files;
    if (typeof stats.tokens === 'number') this.tokens = stats.tokens;
  }

  syncRaw() {
    const { child } = this;
    if (child && typeof child.raw === 'function') this.rawText = child.raw();
  }

  record() {
    this.captureStats();
    const saved = {
      id: this.id,
      cliId: this.cliId,
      name: this.name,
      model: this.model,
      choice: this.choice,
      command: this.command,
      plan: this.plan,
      action: this.action,
      ...outcome(this),
      elapsed: elapsedSeconds(this),
      startedAt: this.startedAt,
    };
    if (this.task) saved.task = this.task;
    if (this.title) saved.title = this.title;
    if (this.logName) saved.log = this.logName;
    if (this.rawName) saved.raw = this.rawName;
    if (this.resume) saved.resume = this.resume;
    if (this.session) saved.session = this.session;
    if (typeof this.files === 'number') saved.files = this.files;
    return saved;
  }

  close(status, exit, output) {
    this.status = status;
    this.exit = exit;
    this.output = output;
    this.endedAt = Date.now();
    this.child = null;
    this.stopping = false;
  }

  stop() {
    this.close('stopped', null, withNotice(this.output, 'terminated'));
  }

  finish(result) {
    this.captureStats(result.stats);
    this.close(exitLabel(result.status), result.status, result.text ?? '');
  }
}

const restoreJobs = (saved) => {
  const jobs = [];
  let nextId = 1;
  for (const item of listOf(saved)) {
    // Signing in was a run of its own before agents were reached over ACP
    if (!isHashObject(item) || item.action === 'login') continue;
    const job = AgentJob.restore(item, nextId);
    nextId = Math.max(nextId, job.id + 1);
    jobs.push(job);
  }
  return { jobs, nextId };
};

const migrateLegacy = (root) => {
  const found = legacyItems(root);
  if (!found) return;
  if (found.items.length) {
    const restored = restoreJobs(found.items);
    saveRunFiles(root, restored.jobs);
  }
  dropLegacy(found, root);
};

const readRunList = (root) => {
  migrateLegacy(root);
  return readAgentItems(root);
};

// Runs that go on in a worktree which is not shown. Each list is saved in
// the logs of its own directory and is taken back when that one is shown
class AwayRuns {
  constructor() {
    this.lists = new Map();
  }

  park(root, jobs) {
    if (root && jobs.some(isRunning)) this.lists.set(root, jobs);
  }

  take(root) {
    const jobs = this.lists.get(root);
    this.lists.delete(root);
    return jobs;
  }

  jobs() {
    return [...this.lists.values()].flat();
  }

  rootOf(job) {
    for (const entry of this.lists) {
      if (entry[1].includes(job)) return entry[0];
    }
    return '';
  }

  save() {
    for (const entry of this.lists) {
      const root = entry[0];
      const jobs = entry[1];
      saveRunFiles(root, jobs);
      if (!jobs.some(isRunning)) this.lists.delete(root);
    }
  }

  // The count of runs in work by directory, with the list that is shown
  counts(root, jobs) {
    const lists = [...this.lists.entries()];
    if (root) lists.push([root, jobs]);
    const live = new Map();
    for (const entry of lists) {
      const dir = entry[0];
      const list = entry[1];
      const count = list.filter(isRunning).length;
      if (count) live.set(dir, count);
    }
    return live;
  }
}

module.exports = {
  RUN_KEEP,
  elapsedLabel,
  textOf,
  assignLog,
  stemOf,
  orderedSessions,
  runBlock,
  panelSessions,
  runningJobs,
  withLiveRuns,
  writeJob,
  saveRunFiles,
  AgentJob,
  restoreJobs,
  readRunList,
  AwayRuns,
};

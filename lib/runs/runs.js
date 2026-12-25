'use strict';

const fs = require('node:fs');
const path = require('node:path');

const { isHashObject } = require('metautil');

const utilities = require('../common/utilities.js');
const { readJson, listDir, trimText, cmpEn } = utilities;
const { LOG_DIR } = require('../common/files.js');
const { stripAnsi } = require('../term/ansi.js');
const { isPassingTest } = require('./output.js');
const { nextLogFile } = require('./logs.js');

const RUNS_REL = `${LOG_DIR}/.runs`;
const RUNS_KEEP = 24;
const WRITE_MS = 150;
const HEARTBEAT_MS = 1000;
const HEARTBEAT_STALE_MS = 5000;
const FAILING_TEST = /^\s*(?:not ok \d+|[✖✗×]) /;
const AGENT_RECORD = /-agent-\d+\.json$/;
const LIFECYCLE_EVENT = 'npm_lifecycle_event';

const logDir = (root) => path.join(root, LOG_DIR);

const runsDir = (root) => path.join(root, RUNS_REL);

const isRunsRel = (rel) => {
  if (rel === LOG_DIR || rel === RUNS_REL || rel.startsWith(`${RUNS_REL}/`)) {
    return true;
  }
  if (!rel.startsWith(`${LOG_DIR}/`)) return false;
  const name = rel.slice(LOG_DIR.length + 1);
  if (name.includes('/')) return false;
  return name.endsWith('.json') || name.endsWith('.log');
};

const commandLabel = (program, args) =>
  [path.basename(program), ...args].join(' ').trim();

const isFailingTest = (line) => FAILING_TEST.test(stripAnsi(line));

const pidAlive = (pid) => {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
};

const readRecord = (file) => {
  const record = readJson(file);
  return isHashObject(record) && record.id ? record : null;
};

const listJson = (dir) => listDir(dir).filter((name) => name.endsWith('.json'));

const isCommandRun = (record) =>
  Boolean(record && record.id && record.progress && !record.cliId);

const settleRecord = (record, alive = pidAlive, now = Date.now) => {
  if (record.status !== 'running') return record;
  const activeAt = Number(record.activeAt);
  const current = Number(now());
  const fresh =
    record.v >= 2 &&
    Number.isFinite(activeAt) &&
    Number.isFinite(current) &&
    current - activeAt <= HEARTBEAT_STALE_MS;
  if (fresh && alive(record.pid)) return record;
  const endedAt =
    Number(record.endedAt) || activeAt || Number(record.startedAt) || 0;
  return { ...record, status: 'aborted', endedAt };
};

// The commands recorded in a directory: agent runs keep their own records there
const commandRuns = (dir) => {
  const runs = [];
  for (const name of listJson(dir)) {
    const record = readRecord(path.join(dir, name));
    if (isCommandRun(record)) runs.push({ name, record: settleRecord(record) });
  }
  return runs;
};

const newestFirst = (runs) => {
  const records = runs.map((run) => run.record);
  return records.sort((left, right) => right.startedAt - left.startedAt);
};

const readRuns = (root) =>
  newestFirst(commandRuns(logDir(root)).concat(commandRuns(runsDir(root))));

const writeRecord = (file, record) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.tmp`;
  const text = JSON.stringify(record);
  try {
    fs.writeFileSync(temp, text);
    fs.renameSync(temp, file);
  } catch {
    fs.writeFileSync(file, text);
  }
};

const removeStem = (dir, jsonName) => {
  const stem = jsonName.replace(/\.json$/, '');
  const suffixes = ['.json', '.log', '.raw', '.raw.log'];
  for (const suffix of suffixes) {
    fs.rmSync(path.join(dir, `${stem}${suffix}`), { force: true });
  }
};

const startOf = (run) => Number(run.record.startedAt) || 0;

const byStart = (left, right) =>
  startOf(left) - startOf(right) || cmpEn(left.name, right.name);

const pruneRuns = (root, stored) => {
  const commands = stored.filter((run) => !AGENT_RECORD.test(run.name));
  const extra = Math.max(0, commands.length - RUNS_KEEP);
  const oldest = commands.sort(byStart).slice(0, extra);
  for (const run of oldest) removeStem(logDir(root), run.name);
  const legacy = runsDir(root);
  const old = listJson(legacy).sort();
  const leftover = old.length - RUNS_KEEP;
  for (let i = 0; i < leftover; i++) {
    fs.rmSync(path.join(legacy, old[i]), { force: true });
  }
};

const previousTotal = (records, command) => {
  for (const record of records) {
    if (record.command !== command) continue;
    if (record.status === 'running' || record.status === 'aborted') continue;
    const { done = 0, failed = 0 } = record.progress;
    if (done + failed > 0) return done + failed;
  }
  return 0;
};

const sumField = (reports, key) => {
  let total = null;
  for (const item of reports) {
    const value = item.summary[key];
    if (typeof value !== 'number') continue;
    total = (total ?? 0) + value;
  }
  return total;
};

const summarizeDocument = (doc) => {
  if (!doc || !Array.isArray(doc.reports)) return null;
  const reports = doc.reports;
  const durations = reports.map((item) => item.summary.duration);
  let problems = 0;
  for (const item of reports) problems += item.problems.length;
  return {
    tools: reports.map((item) => item.tool),
    tests: sumField(reports, 'tests'),
    passed: sumField(reports, 'passed'),
    failed: sumField(reports, 'failed'),
    skipped: sumField(reports, 'skipped'),
    errors: sumField(reports, 'errors'),
    warnings: sumField(reports, 'warnings'),
    duration: durations.find(Boolean) ?? '',
    problems,
  };
};

const safely = (fn) => {
  try {
    fn();
  } catch {
    // run records are best effort
  }
};

class Tracker {
  constructor() {
    this.progress = { done: 0, failed: 0 };
    this.carry = '';
  }

  feed(chunk) {
    const parts = `${this.carry}${chunk}`.split('\n');
    this.carry = parts.pop();
    const progress = this.progress;
    for (const line of parts) {
      if (isPassingTest(line)) progress.done += 1;
      else if (isFailingTest(line)) progress.failed += 1;
    }
  }
}

class RunRecorder {
  constructor(root, command, options = {}) {
    this.root = root;
    this.clock = options.now ?? Date.now;
    this.tracker = new Tracker();
    this.lastWrite = 0;
    this.closed = false;
    this.heartbeat = null;
    this.slot = Object.hasOwn(options, 'slot') ? options.slot : null;
    if (!Object.hasOwn(options, 'slot')) {
      try {
        this.slot = nextLogFile(root, command);
      } catch {
        this.slot = null;
      }
    }
    const startedAt = this.clock();
    const env = options.env || process.env;
    this.record = {
      v: 2,
      id: `${startedAt}-${process.pid}`,
      pid: process.pid,
      command,
      script: trimText(env[LIFECYCLE_EVENT]),
      cwd: root,
      startedAt,
      endedAt: 0,
      activeAt: startedAt,
      status: 'running',
      exit: null,
      progress: { ...this.tracker.progress, expected: 0 },
      result: null,
    };
    if (this.slot) {
      this.record.log = this.slot.name;
      this.record.raw = this.slot.rawName;
    }
    safely(() => {
      const stored = commandRuns(logDir(root));
      const records = newestFirst(stored.concat(commandRuns(runsDir(root))));
      this.record.progress.expected = previousTotal(records, command);
      pruneRuns(root, stored);
      this.write();
    });
    if (this.slot) {
      this.heartbeat = setInterval(() => {
        safely(() => this.write());
      }, HEARTBEAT_MS);
      this.heartbeat.unref();
    }
  }

  write() {
    if (!this.slot) return;
    if (!this.closed) this.record.activeAt = this.clock();
    Object.assign(this.record.progress, this.tracker.progress);
    writeRecord(this.slot.jsonFull, this.record);
  }

  feed(chunk) {
    if (this.closed) return;
    this.tracker.feed(chunk);
    const now = this.clock();
    if (now - this.lastWrite < WRITE_MS) return;
    this.lastWrite = now;
    safely(() => this.write());
  }

  finish(status, result = null) {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.heartbeat);
    this.heartbeat = null;
    const record = this.record;
    record.endedAt = this.clock();
    record.exit = status;
    record.status = status === 0 ? 'passed' : 'failed';
    record.result = result;
    safely(() => this.write());
  }
}

module.exports = {
  logDir,
  runsDir,
  isRunsRel,
  commandLabel,
  settleRecord,
  readRuns,
  summarizeDocument,
  Tracker,
  RunRecorder,
};

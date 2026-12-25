'use strict';

const path = require('node:path');

const { npmOpts, spawnCmd } = require('../common/process.js');
const { withNewline } = require('../common/utilities.js');
const { nextLogFile, saveLogs } = require('../runs/logs.js');
const { toolHint, buildDocument } = require('./parse.js');
const { renderDocument } = require('./render.js');
const runs = require('../runs/runs.js');
const { RunRecorder, commandLabel, summarizeDocument } = runs;

const OUTPUTS = ['md', 'raw'];
const PIPE = ['ignore', 'pipe', 'pipe'];
const EXIT_DRAIN_MS = 100;

const spawnCommand = (command, options) => {
  const { program, args } = command;
  return spawnCmd(program, args, npmOpts(options));
};

const collect = (child, onOut, onErr) =>
  new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    let exitTimer = null;
    const finish = (status, release = false) => {
      if (settled) return;
      settled = true;
      clearTimeout(exitTimer);
      if (release) {
        if (child.stdout) child.stdout.destroy();
        if (child.stderr) child.stderr.destroy();
      }
      resolve({ status, stdout, stderr });
    };
    if (child.stdout) {
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk) => {
        stdout += chunk;
        if (onOut) onOut(chunk);
      });
    }
    if (child.stderr) {
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (chunk) => {
        stderr += chunk;
        if (onErr) onErr(chunk);
      });
    }
    child.on('error', (error) => {
      stderr += `${error.message}\n`;
      finish(1);
    });
    child.on('exit', (status) => {
      if (settled) return;
      exitTimer = setTimeout(() => finish(status ?? 1, true), EXIT_DRAIN_MS);
    });
    child.on('close', (status) => finish(status ?? 1));
  });

const beginRun = (cwd, command) => {
  let slot = null;
  try {
    slot = nextLogFile(cwd, path.basename(command.program));
  } catch {
    // ignore errors
  }
  const label = commandLabel(command.program, command.args);
  return new RunRecorder(cwd, label, { slot });
};

const documentOf = (command, result, cwd) => {
  const hint = toolHint(command.program, command.args);
  const { stdout, stderr, status } = result;
  return buildDocument(stdout, stderr, cwd, status, hint);
};

const rawStreams = (stdout, stderr) => {
  if (!stderr.trim()) return stdout;
  const lead = withNewline(stdout);
  return `${lead}# stderr\n${stderr}`;
};

const runInherit = async (command, cwd, env) => {
  try {
    const child = spawnCommand(command, { cwd, env, stdio: 'inherit' });
    return (await collect(child)).status;
  } catch {
    return 1;
  }
};

// A live run passes the output through as it comes and adds nothing of its own,
// not even its errors; otherwise the report is printed at the end
const runPiped = async (proc, command, { cwd, env, live }) => {
  const recorder = beginRun(cwd, command);
  const slot = recorder.slot;
  const fail = (error) => {
    if (!live) proc.stderr.write(`reslop: ${error.message}\n`);
  };
  const onOut = (chunk) => {
    if (live) proc.stdout.write(chunk);
    recorder.feed(chunk);
  };
  const onErr = (chunk) => {
    if (live) proc.stderr.write(chunk);
  };
  const childEnv = { ...env, RESLOP_CAPTURE: '1' };
  let child = null;
  try {
    child = spawnCommand(command, { cwd, env: childEnv, stdio: PIPE });
  } catch (error) {
    fail(error);
    recorder.finish(1);
  }
  if (!child) return 1;
  const result = await collect(child, onOut, onErr);
  const doc = documentOf(command, result, cwd);
  const text = renderDocument(doc, slot ? slot.rawName : '');
  recorder.finish(result.status, summarizeDocument(doc));
  if (!live) proc.stdout.write(text);
  if (!slot) return result.status;
  try {
    await saveLogs(slot, text, rawStreams(result.stdout, result.stderr));
  } catch (error) {
    fail(error);
  }
  return result.status;
};

const runCapture = async (proc, deps = {}) => {
  const argv = proc.argv.slice(2);
  if (argv[1] !== '--' || !argv[2]) {
    proc.stderr.write('reslop: missing command\n');
    proc.stderr.write('Usage: reslop t -- <program> [args]\n');
    return 1;
  }
  const command = { program: argv[2], args: argv.slice(3) };
  const env = proc.env ?? {};
  const mode = env.RESLOP_OUTPUT || 'md';
  if (!OUTPUTS.includes(mode)) {
    proc.stderr.write(`reslop: unknown RESLOP_OUTPUT ${env.RESLOP_OUTPUT}\n`);
    return 1;
  }
  const cwd = deps.cwd ?? proc.cwd();
  if (env.RESLOP_CAPTURE === '1') return runInherit(command, cwd, env);
  return runPiped(proc, command, { cwd, env, live: mode === 'raw' });
};

module.exports = {
  collect,
  runCapture,
};

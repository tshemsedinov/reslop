'use strict';

const { spawn } = require('node:child_process');

const common = require('../common/process.js');
const { spawnBase, spawnCmd, npmBin, npmOpts } = common;

const KILL_MS = 200;

const signalPid = (pid, signal) => {
  try {
    process.kill(pid, signal);
    return true;
  } catch {
    return false;
  }
};

// On POSIX a detached child leads a process group of its own
const signalTree = (pid, signal) => {
  if (!signalPid(-pid, signal)) signalPid(pid, signal);
};

const killTree = (proc) => {
  const pid = proc.pid;
  if (!pid) return;
  if (process.platform === 'win32') {
    const killer = spawn(
      'taskkill',
      ['/pid', `${pid}`, '/t', '/f'],
      spawnBase({ stdio: 'ignore' }),
    );
    return void killer.on('error', () => proc.kill());
  }
  signalTree(pid, 'SIGTERM');
  const timer = setTimeout(signalTree, KILL_MS, pid, 'SIGKILL');
  timer.unref();
  proc.once('close', () => clearTimeout(timer));
};

const tied = new Set();

// Timers do not run in an exit handler, so the wait before SIGKILL blocks,
// once for all processes
const endTied = () => {
  for (const proc of tied) killTree(proc);
  if (process.platform === 'win32') return;
  const lock = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(lock, 0, 0, KILL_MS);
  for (const proc of tied) if (proc.pid) signalTree(proc.pid, 'SIGKILL');
};

// Ends the process when reslop exits, until the returned function is called
const endOnExit = (proc) => {
  if (!tied.size) process.once('exit', endTied);
  tied.add(proc);
  return () => {
    tied.delete(proc);
    if (!tied.size) process.off('exit', endTied);
  };
};

const commandEnv = (base = process.env) => {
  const env = { ...base };
  if (!env.NO_COLOR && !env.FORCE_COLOR) env.FORCE_COLOR = '1';
  if (!env.TERM) env.TERM = 'xterm-256color';
  env.RESLOP_OUTPUT = 'raw';
  return env;
};

class RunProcess {
  constructor(onData, onClose) {
    this.onData = onData;
    this.onClose = onClose;
    this.child = null;
    this.text = '';
    this.settled = false;
    this.stopped = false;
  }

  get closed() {
    return this.stopped || this.settled;
  }

  show(text) {
    this.text = text;
    this.onData(text);
  }

  finish(status) {
    if (this.settled) return;
    this.settled = true;
    this.onClose({ status, text: this.text });
  }

  kill() {
    if (this.closed) return;
    this.stopped = true;
    killTree(this.child);
  }

  raw() {
    return this.text;
  }
}

class PipeProcess extends RunProcess {
  start(cmd, args, options) {
    try {
      this.child = spawnCmd(cmd, args, options);
    } catch (error) {
      this.text = `${error.message}\n`;
      this.finish(1);
      return this;
    }
    const { child } = this;
    for (const stream of [child.stdout, child.stderr]) {
      if (!stream) continue;
      stream.setEncoding('utf8');
      stream.on('data', (chunk) => this.push(chunk));
    }
    child.on('error', (error) => {
      if (!this.stopped) this.text += `${error.message}\n`;
      this.finish(1);
    });
    child.on('close', (status) => this.finish(status));
    return this;
  }

  push(chunk) {
    if (!this.closed) this.show(this.text + chunk);
  }

  closeInput() {
    const stdin = this.child && this.child.stdin;
    if (stdin) stdin.on('error', () => {}).end();
  }
}

const startNpm = (cwd, entry, onData, onClose) => {
  const isBin = entry.kind === 'bin';
  const args = isBin ? ['exec', '--', entry.name] : ['run', entry.name];
  const detached = process.platform !== 'win32';
  const options = npmOpts({ cwd, env: commandEnv(), detached });
  return new PipeProcess(onData, onClose).start(npmBin(), args, options);
};

module.exports = {
  killTree,
  endOnExit,
  commandEnv,
  RunProcess,
  PipeProcess,
  startNpm,
};

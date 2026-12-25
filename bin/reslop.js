#!/usr/bin/env node
'use strict';

const { enableCompileCache } = require('node:module');

// Before the other modules load, so they start from compiled code. Node 18 and
// 20 have no such cache, and without a writable directory it stays off
if (enableCompileCache) enableCompileCache();

const { errorMessage } = require('../lib/common/utilities.js');

const fail = (reason) => {
  try {
    const { LEAVE_TERM } = require('../lib/session/terminal.js');
    process.stdout.write(LEAVE_TERM);
  } catch {
    // ignore
  }
  process.stderr.write(`reslop: ${errorMessage(reason)}\n`);
  process.exit(1);
};

process.on('uncaughtException', fail);
process.on('unhandledRejection', fail);

const start = () => {
  if (process.argv[2] !== 't') return require('../lib/cli.js').run(process);
  return require('../lib/report/run.js').runCapture(process, {});
};

start().then((code) => process.exit(code), fail);

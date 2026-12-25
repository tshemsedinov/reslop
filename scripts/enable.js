#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { spawnBase } = require('../lib/common/process.js');
const paths = require('./install-paths.js');
const { IS_WIN, home, customDir, destDir, dest } = paths;
const { installShellPath } = require('./shell-path.js');

const binSrc = path.join(path.resolve(__dirname, '..'), 'bin', 'reslop.js');

const installWrapper = (linkError) => {
  try {
    fs.unlinkSync(dest);
  } catch {
    // ignore missing dest
  }
  const wrapper = `#!/usr/bin/env bash
exec node ${JSON.stringify(binSrc)} "$@"
`;
  try {
    fs.writeFileSync(dest, wrapper, { mode: 0o755, flag: 'wx' });
    console.log(`reslop: installed wrapper ${dest}`);
    console.log(`(symlink failed: ${linkError.message}; used wrapper instead)`);
  } catch (error) {
    console.error(`reslop: could not install bin at ${dest}: ${error.message}`);
    process.exit(1);
  }
};

const installBin = () => {
  try {
    fs.chmodSync(binSrc, 0o755);
  } catch {
    // Windows
  }
  fs.mkdirSync(destDir, { recursive: true });
  try {
    fs.lstatSync(dest);
    fs.unlinkSync(dest);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  if (IS_WIN) {
    const quoted = `"${binSrc.replaceAll('"', '')}"`;
    fs.writeFileSync(dest, `@echo off\r\nnode ${quoted} %*\r\n`);
    console.log(`reslop: installed ${dest}`);
    return;
  }
  try {
    fs.symlinkSync(binSrc, dest);
    console.log(`reslop: linked ${dest} → ${binSrc}`);
  } catch (error) {
    installWrapper(error);
  }
};

const installEnvironment = () => {
  try {
    const envDir = path.join(home, '.config', 'environment.d');
    fs.mkdirSync(envDir, { recursive: true });
    const envFile = path.join(envDir, 'reslop.conf');
    fs.writeFileSync(envFile, `PATH=${destDir}:$PATH\n`);
    console.log(`reslop: wrote ${envFile}`);
  } catch (error) {
    console.log(`reslop: skip environment.d (${error.message})`);
  }
};

installBin();
let sourceFile = '';
if (!IS_WIN) {
  installEnvironment();
  sourceFile = installShellPath(home, process.env.SHELL, customDir);
}

const check = spawnSync(
  dest,
  [],
  spawnBase({ encoding: 'utf8', shell: IS_WIN }),
);
if (check.error) {
  console.error('reslop: enable finished but binary failed to run:');
  console.error(check.error.message);
  process.exit(1);
}

const PATH_STEP = [
  'Ready. Add this directory to PATH if needed:',
  '',
  `  ${destDir}`,
];
const SHELL_STEP = [
  'Ready. Apply in this terminal:',
  '',
  `  . "${sourceFile}"`,
];
const pathStep = sourceFile ? SHELL_STEP : PATH_STEP;
const ready = ['', ...pathStep, '', 'Then run reslop from any git repository.'];
console.log([...ready, ''].join('\n'));

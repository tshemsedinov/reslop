#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');

const { home, dest, removeMarkedBlock } = require('./install-paths.js');

try {
  fs.lstatSync(dest);
  fs.unlinkSync(dest);
  console.log(`reslop: removed ${dest}`);
} catch (error) {
  console.log(`reslop: could not remove bin (${error.message})`);
}

const generated = [
  path.join(home, '.bashrc.d', 'reslop.sh'),
  path.join(home, '.config', 'environment.d', 'reslop.conf'),
];

for (const file of generated) {
  if (!fs.existsSync(file)) continue;
  fs.unlinkSync(file);
  console.log(`reslop: removed ${file}`);
}

const profiles = ['.bashrc', '.zshrc', '.profile'];

for (const name of profiles) {
  removeMarkedBlock(path.join(home, name), 'cleaned');
}

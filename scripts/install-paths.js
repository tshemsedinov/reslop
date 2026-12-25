'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { IS_WIN } = require('../lib/common/process.js');

const MARK_BEGIN = '# >>> reslop >>>';
const MARK_END = '# <<< reslop <<<';
const MARKED_BLOCK = new RegExp(`${MARK_BEGIN}[\\s\\S]*?${MARK_END}\\n?`, 'm');

const home = os.homedir();
const LOCAL_BIN = path.join(home, '.local', 'bin');
const binDir = process.env.RESLOP_BIN_DIR;
const customDir = binDir ? path.resolve(binDir) : '';
const destDir = customDir || LOCAL_BIN;
const dest = path.join(destDir, IS_WIN ? 'reslop.cmd' : 'reslop');

const stripMarkedBlock = (text) => text.replace(MARKED_BLOCK, '');

const removeMarkedBlock = (filePath, done) => {
  if (!fs.existsSync(filePath)) return;
  try {
    const text = fs.readFileSync(filePath, 'utf8');
    if (!text.includes(MARK_BEGIN)) return;
    fs.writeFileSync(filePath, stripMarkedBlock(text));
    console.log(`reslop: ${done} ${filePath}`);
  } catch (error) {
    console.log(`reslop: skip ${filePath} (${error.message})`);
  }
};

module.exports = {
  IS_WIN,
  MARK_BEGIN,
  MARK_END,
  home,
  customDir,
  destDir,
  dest,
  stripMarkedBlock,
  removeMarkedBlock,
};

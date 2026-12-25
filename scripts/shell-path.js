'use strict';

const fs = require('node:fs');
const path = require('node:path');

const paths = require('./install-paths.js');
const { MARK_BEGIN, MARK_END, stripMarkedBlock, removeMarkedBlock } = paths;

const DROP_INS = '.bashrc.d';

const SHELL_BLOCK = `${MARK_BEGIN}
export PATH="$HOME/.local/bin:$PATH"
${MARK_END}
`;

const readText = (file) =>
  fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';

const upsertBlock = (file) => {
  let text = stripMarkedBlock(readText(file));
  if (text.length && !text.endsWith('\n')) text += '\n';
  fs.writeFileSync(file, `${text}\n${SHELL_BLOCK}`);
  return file;
};

// The drop-in works only when .bashrc reads its directory
const installBash = (home) => {
  const bashrc = path.join(home, '.bashrc');
  if (!readText(bashrc).includes(DROP_INS)) return upsertBlock(bashrc);
  const dropIn = path.join(home, DROP_INS, 'reslop.sh');
  fs.mkdirSync(path.dirname(dropIn), { recursive: true });
  fs.writeFileSync(dropIn, SHELL_BLOCK, { mode: 0o644 });
  removeMarkedBlock(bashrc, 'cleaned old block from');
  return dropIn;
};

const INSTALL = {
  bash: installBash,
  zsh: (home) => upsertBlock(path.join(home, '.zshrc')),
  sh: (home) => upsertBlock(path.join(home, '.profile')),
};

const SHELL_FILES = { bash: '.bashrc', zsh: '.zshrc', sh: '.profile' };

// Puts the bin directory on PATH in the files of the shells in use here.
// Says which file the shell of the user reads, empty when it is not known.
const installShellPath = (home, shell = '') => {
  const current = path.basename(shell);
  let source = '';
  for (const name in INSTALL) {
    const known = fs.existsSync(path.join(home, SHELL_FILES[name]));
    if (!known && name !== current) continue;
    try {
      const file = INSTALL[name](home);
      console.log(`reslop: updated ${file}`);
      if (name === current) source = file;
    } catch (error) {
      console.log(`reslop: skip ${name} (${error.message})`);
    }
  }
  return source;
};

module.exports = { installShellPath };

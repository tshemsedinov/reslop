'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { installShellPath } = require('../scripts/shell-path.js');
const { MARK_BEGIN } = require('../scripts/install-paths.js');
const { tempDir, removeTree } = require('./helpers.js');

const withHome = async (files, check) => {
  const home = tempDir('reslop-home-');
  const at = (name) => path.join(home, name);
  const read = (name) => fs.readFileSync(at(name), 'utf8');
  try {
    for (const name in files) fs.writeFileSync(at(name), files[name]);
    check({ home, at, read });
  } finally {
    await removeTree(home);
  }
};

const countMarks = (text) => text.split(MARK_BEGIN).length - 1;

test('enable edits a .bashrc that reads no drop-ins', async (t) => {
  t.mock.method(console, 'log', () => {});
  await withHome({ '.bashrc': 'alias a=b\n' }, ({ home, at, read }) => {
    for (let run = 0; run < 2; run++) {
      assert.equal(installShellPath(home, '/bin/bash'), at('.bashrc'));
      assert.equal(countMarks(read('.bashrc')), 1);
    }
    assert.match(read('.bashrc'), /^alias a=b\n/);
    assert.equal(fs.existsSync(at('.bashrc.d')), false);
  });
});

test('enable writes a drop-in for a .bashrc that reads them', async (t) => {
  t.mock.method(console, 'log', () => {});
  const bashrc = 'for rc in ~/.bashrc.d/*; do . "$rc"; done\n';
  await withHome({ '.bashrc': bashrc }, ({ home, read }) => {
    const file = installShellPath(home, '/bin/bash');
    assert.equal(file, path.join(home, '.bashrc.d', 'reslop.sh'));
    assert.equal(countMarks(fs.readFileSync(file, 'utf8')), 1);
    assert.equal(read('.bashrc'), bashrc);
  });
});

test('enable names a file that the current shell reads', async (t) => {
  t.mock.method(console, 'log', () => {});
  await withHome({}, ({ home, at, read }) => {
    assert.equal(installShellPath(home, '/usr/bin/zsh'), at('.zshrc'));
    assert.equal(countMarks(read('.zshrc')), 1);
    assert.equal(fs.existsSync(at('.bashrc')), false);
    assert.equal(installShellPath(home, '/usr/bin/fish'), '');
  });
});

test('enable puts the chosen bin directory on PATH', async (t) => {
  t.mock.method(console, 'log', () => {});
  await withHome({}, ({ home, read }) => {
    installShellPath(home, '/bin/zsh', '/opt/my $tools/bin');
    assert.match(
      read('.zshrc'),
      /^export PATH="\/opt\/my \\\$tools\/bin:\$PATH"$/m,
    );
    installShellPath(home, '/bin/zsh');
    assert.match(
      read('.zshrc'),
      /^export PATH="\$HOME\/\.local\/bin:\$PATH"$/m,
    );
    assert.equal(countMarks(read('.zshrc')), 1);
  });
});

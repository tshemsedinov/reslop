'use strict';

const path = require('node:path');

const { fileExt } = require('metautil');

const { tokensText, words } = require('./core.js');

const PLUGIN_NAMES = words('bash dart js markup text');

const HIGHLIGHTERS = Object.create(null);
const LANG = Object.create(null);

for (const name of PLUGIN_NAMES) {
  for (const plugin of [require(`./${name}.js`)].flat()) {
    for (const id of plugin.langs) {
      HIGHLIGHTERS[id] = plugin.highlight;
      LANG[id] = id;
    }
    Object.assign(LANG, plugin.aliases);
  }
}

const PROSE_BASENAMES = [
  'license',
  'licence',
  'copying',
  'authors',
  'notice',
  'copyright',
];

const mapLang = (name) => {
  if (!name) return 'txt';
  return LANG[name.toLowerCase()] || 'txt';
};

const tokenize = (lang, source) => {
  const key = mapLang(lang);
  const text = source ?? '';
  try {
    return HIGHLIGHTERS[key](text, key);
  } catch (error) {
    // Code nested thousands deep overflows the stack: show it unpainted
    if (!(error instanceof RangeError)) throw error;
    return [{ text, style: 'plain' }];
  }
};

const overlayTokens = (tokens, spans) => {
  const syn = tokens?.length ? tokens : [{ text: '', style: 'plain' }];
  const diff = spans?.length ? spans : [{ text: tokensText(syn) }];
  const pieces = [];
  let tokenIndex = 0;
  let spanIndex = 0;
  let tokenOff = 0;
  let spanOff = 0;
  while (tokenIndex < syn.length && spanIndex < diff.length) {
    const token = syn[tokenIndex];
    const span = diff[spanIndex];
    const tokenText = token.text ?? '';
    const spanText = span.text ?? '';
    const size = Math.min(
      tokenText.length - tokenOff,
      spanText.length - spanOff,
    );
    if (size > 0) {
      const text = tokenText.slice(tokenOff, tokenOff + size);
      const named = typeof token.style === 'string' && token.style;
      const style = named || 'plain';
      const changed = span.changed === true;
      pieces.push({ text, style, changed });
    }
    tokenOff += size;
    spanOff += size;
    if (tokenOff >= tokenText.length) {
      tokenIndex += 1;
      tokenOff = 0;
    }
    if (spanOff >= spanText.length) {
      spanIndex += 1;
      spanOff = 0;
    }
  }
  for (; spanIndex < diff.length; spanIndex++) {
    const span = diff[spanIndex];
    const text = (span.text ?? '').slice(spanOff);
    if (text) {
      const style = 'plain';
      const changed = span.changed === true;
      pieces.push({ text, style, changed });
    }
    spanOff = 0;
  }
  return pieces;
};

const isProse = (base) => {
  const stem = base.replace(/\.(txt|text|md|markdown)$/, '');
  return PROSE_BASENAMES.includes(stem);
};

const detectLang = (filePath) => {
  const base = path.basename(filePath || '').toLowerCase();
  if (base.endsWith('.d.ts')) return 'dts';
  if (isProse(base)) return 'md';
  if (base.endsWith('.log')) return 'log';
  if (base.startsWith('.') || !base.includes('.')) return 'dot';
  const ext = fileExt(base);
  return ext ? mapLang(ext) : 'dot';
};

module.exports = {
  tokensText,
  tokenize,
  overlayTokens,
  detectLang,
};

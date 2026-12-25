'use strict';

const fs = require('node:fs');
const path = require('node:path');

const { REVIEW_DIR } = require('../common/files.js');
const { toInt, writeJson } = require('../common/utilities.js');

const TEMPLATE_SHOW = 5;

const TEMPLATES_FILE = '.templates';

const LEGACY_TEMPLATES = 'templates.json';

const rankedTemplates = (templates) => {
  const ranked = [...templates];
  ranked.sort((a, b) => {
    const byCount = b.count - a.count;
    if (byCount) return byCount;
    return a.text.localeCompare(b.text);
  });
  return ranked;
};

const prefixTemplates = (templates, prefix) => {
  if (!prefix) return templates;
  return templates.filter((entry) => entry.text.startsWith(prefix));
};

const upsertTemplate = (templates, text) => {
  const trimmed = text.trim();
  if (!trimmed) return templates;
  const next = [...templates];
  const i = next.findIndex((entry) => entry.text === trimmed);
  if (i < 0) {
    next.push({ text: trimmed, count: 1 });
    return next;
  }
  const prev = next[i];
  next[i] = { text: prev.text, count: prev.count + 1 };
  return next;
};

const templateEntries = (data) => {
  if (!Array.isArray(data)) return [];
  const templates = [];
  for (const entry of data) {
    if (!entry || typeof entry.text !== 'string') continue;
    const count = toInt(entry.count);
    templates.push({
      text: entry.text,
      count: Number.isFinite(count) ? count : 1,
    });
  }
  return templates;
};

const readTemplateFile = (file) => {
  try {
    return templateEntries(JSON.parse(fs.readFileSync(file, 'utf8')));
  } catch (error) {
    if (error && error.code === 'ENOENT') return null;
    return [];
  }
};

const loadTemplates = (dir) => {
  const folder = path.join(dir, REVIEW_DIR);
  const current = readTemplateFile(path.join(folder, TEMPLATES_FILE));
  if (current) return current;
  const legacy = readTemplateFile(path.join(folder, LEGACY_TEMPLATES));
  return legacy ?? [];
};

// The templates are written when they change, which retires the old file;
// a plan is saved far more often than a template is used
const saveTemplates = (notes, top) => {
  const text = JSON.stringify(notes.templates);
  if (text === notes.templatesSaved) return;
  writeJson(path.join(top, REVIEW_DIR, TEMPLATES_FILE), notes.templates);
  try {
    fs.rmSync(path.join(top, REVIEW_DIR, LEGACY_TEMPLATES));
  } catch {
    // ignore when the old templates file is already gone
  }
  notes.templatesSaved = text;
};

module.exports = {
  TEMPLATE_SHOW,
  rankedTemplates,
  prefixTemplates,
  upsertTemplate,
  loadTemplates,
  saveTemplates,
};

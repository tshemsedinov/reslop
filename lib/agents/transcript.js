'use strict';

const { isHashObject } = require('metautil');

const { listOf, flatText } = require('../common/utilities.js');
const { WRITE_KINDS } = require('./allow.js');

const TITLE_MAX = 200;
const TOOL_MARK = { completed: '✔', failed: '✖' };
const RUNNING_MARK = '▸';
const THOUGHT_MARK = '│ ';
const CHUNK_KIND = new Map([
  ['agent_message_chunk', 'text'],
  ['agent_thought_chunk', 'thought'],
]);

const chunkText = (content) => {
  if (!isHashObject(content)) return '';
  return content.type === 'text' ? `${content.text ?? ''}` : '';
};

const quoted = (text) => {
  const body = text.replace(/^(?:[ \t]*\r?\n)+/, '').replace(/(?:\r?\n)+$/, '');
  if (!body.trim()) return '';
  return body
    .split('\n')
    .map((line) => `${THOUGHT_MARK}${line}`)
    .join('\n');
};

const rootPrefix = (root) => {
  const slash = `${root ?? ''}`.replaceAll('\\', '/');
  const trimmed = slash.replace(/\/+$/, '');
  return trimmed ? `${trimmed}/` : '';
};

const FACE = {
  text: (block) => block.text.replace(/\n+$/, ''),
  thought: (block) => quoted(block.text),
  note: (block) => `△ ${block.text}`,
  tool: (block) => {
    const title = block.title || block.tool || 'tool';
    if (block.denied) return `${TOOL_MARK.failed} denied: ${title}`;
    return `${TOOL_MARK[block.status] ?? RUNNING_MARK} ${title}`;
  },
};

// The session updates of a run as the text its log shows
class Transcript {
  constructor(root = '') {
    // Agents name files by full path: inside the repository it is noise
    this.prefix = rootPrefix(root);
    this.blocks = [];
    this.tools = new Map();
    this.files = new Set();
    this.tokens = null;
    this.cache = null;
  }

  // Each block keeps its shown text, `null` once the block has changed: a long
  // run repaints its log on every update
  add(kind, fields) {
    const block = { kind, face: null, ...fields };
    this.blocks.push(block);
    this.cache = null;
    return block;
  }

  touch(block) {
    block.face = null;
    this.cache = null;
  }

  note(text) {
    const line = flatText(text, TITLE_MAX);
    if (line) this.add('note', { text: line });
  }

  fail(error) {
    const text = `${(error && error.message) || error || 'failed'}`.trim();
    this.add('text', { text: `✖ ${text}` });
  }

  write(kind, text) {
    if (!text) return;
    const last = this.blocks.at(-1);
    if (!last || last.kind !== kind) return void this.add(kind, { text });
    last.text += text;
    this.touch(last);
  }

  title(text) {
    const line = `${text ?? ''}`.replaceAll('\\', '/');
    const stripped = this.prefix ? line.replaceAll(this.prefix, '') : line;
    return flatText(stripped, TITLE_MAX);
  }

  deny(call) {
    this.tool(call).denied = true;
  }

  tool(update) {
    const id = `${update.toolCallId ?? ''}`;
    const known = this.tools.get(id);
    const block = known ?? this.add('tool', { title: '', status: '' });
    if (!known) this.tools.set(id, block);
    const { title, status, kind } = update;
    if (typeof title === 'string') block.title = this.title(title);
    if (typeof status === 'string') block.status = status;
    if (typeof kind === 'string') block.tool = kind;
    this.touch(block);
    if (!WRITE_KINDS.includes(block.tool)) return block;
    const listed = listOf(update.locations);
    for (const location of listed) {
      const file = isHashObject(location) ? location.path : '';
      if (file) this.files.add(file);
    }
    return block;
  }

  update(update) {
    if (!isHashObject(update)) return;
    const type = update.sessionUpdate;
    const kind = CHUNK_KIND.get(type);
    if (kind) return void this.write(kind, chunkText(update.content));
    if (type === 'tool_call' || type === 'tool_call_update') {
      return void this.tool(update);
    }
    if (type !== 'usage_update') return;
    if (Number.isFinite(update.used)) this.tokens = update.used;
  }

  text() {
    if (this.cache !== null) return this.cache;
    let out = '';
    let prev = '';
    for (const block of this.blocks) {
      block.face ??= FACE[block.kind](block);
      if (!block.face) continue;
      const joined = prev === 'tool' && block.kind === 'tool';
      if (out) out += joined ? '\n' : '\n\n';
      out += block.face;
      prev = block.kind;
    }
    this.cache = out ? `${out}\n` : '';
    return this.cache;
  }
}

module.exports = { Transcript };

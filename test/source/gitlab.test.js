'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');

const gitlab = require('../../lib/source/gitlab.js');
const { parseGitlabMrUrl, parseGitlabIssueUrl, gitlabToken } = gitlab;
const { parseGitlabIssueListUrl } = gitlab;
const { loadMergeRequest, loadGitlabIssue } = gitlab;
const { mrApiUrl, discussionToNotes } = gitlab;
const { parseDiff, itemsFromFiles } = require('../../lib/diff/diff.js');
const { jsonResponse, CHANGE_DIFF: MR_DIFF } = require('../helpers.js');

const MR = {
  host: 'gitlab.com',
  project: 'acme/app',
  number: 123,
  origin: 'https://gitlab.com',
};

const MR_JSON = JSON.parse(`{
  "iid": 123,
  "title": "Fix parser",
  "web_url": "https://gitlab.com/acme/app/-/merge_requests/123",
  "author": { "username": "alice" },
  "target_branch": "main",
  "source_branch": "fix-parser",
  "references": { "full": "acme/app!123" }
}`);

const expectedMr = {
  host: 'gitlab.com',
  project: 'acme/app',
  number: 123,
  origin: 'https://gitlab.com',
};

const GL_ISSUE = {
  host: 'gitlab.com',
  project: 'acme/app',
  number: 12,
  origin: 'https://gitlab.com',
};

const GL_ISSUE_JSON = JSON.parse(`{
  "iid": 12,
  "title": "Add import",
  "description": "from the cli",
  "state": "opened",
  "web_url": "https://gitlab.com/acme/app/-/issues/12",
  "author": { "username": "alice" }
}`);

const mockFetch = (json, diffText, status = 200, routes = {}) => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const headers = init.headers || {};
    calls.push({
      url,
      accept: headers.Accept,
      auth: headers['PRIVATE-TOKEN'] || '',
      method: init.method || 'GET',
    });
    const href = `${url}`;
    if (href.includes('/raw_diffs')) {
      return jsonResponse(status, diffText);
    }
    if (href.includes('/discussions')) {
      const page = routes.discussions ?? [];
      const extra = routes.discussionHeaders ?? {};
      return jsonResponse(200, page, extra);
    }
    return jsonResponse(status, json);
  };
  fetchImpl.calls = calls;
  return fetchImpl;
};

for (const entry of [
  [404, '404 Not Found', /GitLab merge request not found/],
  [429, 'Retry later', /rate limit exceeded/],
  [401, '401 Unauthorized', /GitLab authentication failed/],
]) {
  const status = entry[0];
  const message = entry[1];
  const error = entry[2];
  test(`loadMergeRequest maps ${status} to its error`, async () => {
    const fetch = mockFetch({ message }, '', status);
    const options = { fetch, token: 'tok', retry: { attempts: 1 } };
    await assert.rejects(() => loadMergeRequest(MR, options), error);
  });
}

const inlineDiffNote = (extra = {}) => {
  const path = extra.path ?? 'lib/parser.js';
  const position = {};
  position['position_type'] = extra.positionType ?? 'text';
  position['new_path'] = path;
  position['old_path'] = path;
  position['new_line'] = extra.newLine ?? 2;
  position['old_line'] = extra.oldLine ?? null;
  return {
    id: extra.id ?? 10,
    type: 'DiffNote',
    system: false,
    author: { username: extra.username ?? 'alice' },
    body: extra.body ?? 'use const',
    resolved: extra.resolved === true,
    position,
  };
};

const NEXT_PAGE = {
  Link: `<${mrApiUrl(MR)}/discussions?page=2&per_page=100>; rel="next"`,
  'x-next-page': '2',
};

for (const name in NEXT_PAGE) {
  const value = NEXT_PAGE[name];
  test(`loadMergeRequest paginates discussions by ${name}`, async () => {
    const first = inlineDiffNote({ id: 1, username: 'a', body: 'first' });
    const second = inlineDiffNote({ id: 2, username: 'b', body: 'second' });
    let commentPages = 0;
    const base = mockFetch(MR_JSON, MR_DIFF);
    const fetchImpl = async (url, init) => {
      if (`${url}`.includes('/discussions')) {
        commentPages += 1;
        if (commentPages === 1) {
          return jsonResponse(200, [{ notes: [first] }], { [name]: value });
        }
        return jsonResponse(200, [{ notes: [second] }]);
      }
      return base(url, init);
    };
    const loaded = await loadMergeRequest(MR, { fetch: fetchImpl, token: '' });
    assert.equal(commentPages, 2);
    assert.equal(loaded.imported.blockTasks.length, 2);
    assert.match(loaded.imported.blockTasks[0].text, /first/);
    assert.match(loaded.imported.blockTasks[1].text, /second/);
  });
}

const glIssueFetch = (json, notes, status = 200) => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const headers = init.headers || {};
    calls.push({ url: `${url}`, auth: headers['PRIVATE-TOKEN'] || '' });
    if (`${url}`.includes('/notes')) return jsonResponse(200, notes);
    return jsonResponse(status, json);
  };
  fetchImpl.calls = calls;
  return fetchImpl;
};

test('parseGitlabMrUrl reads gitlab merge request URLs', () => {
  const urls = [
    'https://gitlab.com/acme/app/-/merge_requests/123',
    'https://gitlab.com/acme/app/-/merge_requests/123/',
    'https://gitlab.com/acme/app/-/merge_requests/123/diffs',
    'https://gitlab.com/acme/app/-/merge_requests/123/commits',
    'https://www.gitlab.com/acme/app/-/merge_requests/123',
    'http://gitlab.com/acme/app/-/merge_requests/123',
    'gitlab.com/acme/app/-/merge_requests/123',
    'https://gitlab.com/acme/app/-/merge_requests/123.diff',
    'https://gitlab.com/acme/app/-/merge_requests/123.patch',
    'https://gitlab.com/acme/app/-/merge_requests/123/diffs?w=1',
    'https://gitlab.com/acme/app/-/merge_requests/123#note_9',
    'https://gitlab.com/acme/app/merge_requests/123',
  ];
  for (const url of urls) {
    const parsed = parseGitlabMrUrl(url);
    assert.equal(parsed.host, expectedMr.host, url);
    assert.equal(parsed.project, expectedMr.project, url);
    assert.equal(parsed.number, expectedMr.number, url);
    assert.match(parsed.origin, /^https?:\/\/gitlab\.com$/, url);
  }
});

test('parseGitlabMrUrl reads nested groups and self-hosted hosts', () => {
  const nested = parseGitlabMrUrl(
    'https://gitlab.example.com/group/sub/app/-/merge_requests/9',
  );
  assert.deepEqual(nested, {
    host: 'gitlab.example.com',
    project: 'group/sub/app',
    number: 9,
    origin: 'https://gitlab.example.com',
  });
});

test('parseGitlabMrUrl rejects non merge request URLs', () => {
  const urls = [
    '',
    'lib/parser.js',
    'https://gitlab.com/acme/app',
    'https://gitlab.com/acme/app/-/issues/123',
    'https://gitlab.com/acme/app/-/merge_requests',
    'https://github.com/acme/app/pull/123',
    'https://gitlab.com/acme/app/-/merge_requests/0',
  ];
  for (const url of urls) {
    assert.equal(parseGitlabMrUrl(url), null, url);
  }
});

test('gitlabToken reads GITLAB_TOKEN then GL_TOKEN', () => {
  assert.equal(gitlabToken({ GITLAB_TOKEN: 'a', GL_TOKEN: 'b' }), 'a');
  assert.equal(gitlabToken({ GL_TOKEN: 'b' }), 'b');
  assert.equal(gitlabToken({}), '');
});

test('loadMergeRequest converts a GitLab patch into pr items', async () => {
  const fetch = mockFetch(MR_JSON, MR_DIFF);
  const loaded = await loadMergeRequest(MR, {
    fetch,
    token: '',
    cwd: '/tmp',
  });
  assert.equal(fetch.calls.length, 3);
  const url = mrApiUrl(MR);
  assert.equal(fetch.calls[0].url, url);
  assert.equal(loaded.sourceLabel, '!123');
  assert.equal(loaded.change.title, 'Fix parser');
  assert.equal(loaded.change.author, 'alice');
  assert.equal(loaded.change.repository, 'acme/app');
  assert.equal(loaded.change.base, 'main');
  assert.equal(loaded.change.head, 'fix-parser');
  assert.equal(loaded.change.number, 123);
  assert.equal(loaded.change.source, 'mr');
  assert.deepEqual(loaded.change.files, ['lib/parser.js', 'README.md']);
  assert.equal(loaded.items.length, 2);
  assert.equal(loaded.items[0].origin, 'pr');
  assert.equal(loaded.items[0].file.newPath, 'lib/parser.js');
  assert.ok(loaded.items[0].hunk);
  assert.equal(loaded.items[1].file.newPath, 'README.md');
  assert.deepEqual(loaded.imported, { blockTasks: [], tasks: [] });
});

test('mrApiUrl encodes nested project paths', () => {
  const nested = {
    host: 'gitlab.example.com',
    project: 'group/sub/app',
    number: 9,
    origin: 'https://gitlab.example.com',
  };
  const url = mrApiUrl(nested);
  const encoded = 'group%2Fsub%2Fapp';
  const expected =
    `https://gitlab.example.com/api/v4/projects/${encoded}` +
    '/merge_requests/9';
  assert.equal(url, expected);
});

test('loadMergeRequest sends a private token', async () => {
  const fetch = mockFetch(MR_JSON, MR_DIFF);
  await loadMergeRequest(MR, { fetch, token: 'secret' });
  assert.ok(fetch.calls.length >= 2);
  for (const call of fetch.calls) {
    assert.equal(call.auth, 'secret');
  }
});

test('loadMergeRequest maps network failures', async () => {
  const fetchImpl = async () => {
    const error = new Error('fetch failed');
    error.code = 'ECONNRESET';
    throw error;
  };
  await assert.rejects(
    () =>
      loadMergeRequest(MR, {
        fetch: fetchImpl,
        token: '',
        retry: { attempts: 1 },
      }),
    /GitLab request failed/,
  );
});

test('loadMergeRequest retries a transient network error', async () => {
  const base = mockFetch(MR_JSON, MR_DIFF);
  let calls = 0;
  const fetchImpl = async (url, init) => {
    calls += 1;
    if (calls === 1) {
      const error = new Error('fetch failed');
      error.code = 'ECONNRESET';
      throw error;
    }
    return base(url, init);
  };
  const loaded = await loadMergeRequest(MR, {
    fetch: fetchImpl,
    token: '',
    retry: { delayMs: 0 },
  });
  assert.equal(loaded.change.number, 123);
  assert.ok(calls >= 3);
});

test('loadMergeRequest rejects invalid merge request JSON', async () => {
  const fetchImpl = async (url) => {
    if (`${url}`.includes('/raw_diffs')) {
      return jsonResponse(200, MR_DIFF);
    }
    return jsonResponse(200, 'not json {');
  };
  await assert.rejects(
    () => loadMergeRequest(MR, { fetch: fetchImpl, token: '' }),
    /invalid merge request payload/,
  );
});

test('discussionToNotes maps an inline comment onto hunk feedback', () => {
  const items = itemsFromFiles(parseDiff(MR_DIFF), 'pr');
  const notes = discussionToNotes([{ notes: [inlineDiffNote()] }], items);
  assert.equal(notes.blockTasks.length, 1);
  assert.equal(notes.tasks.length, 0);
  const note = notes.blockTasks[0];
  assert.equal(note.file, 'lib/parser.js');
  assert.equal(note.oldStart, 1);
  assert.equal(note.newStart, 1);
  assert.equal(note.blockId, 0);
  assert.equal(note.origin, 'pr');
  assert.equal(note.text, '@alice review at gitlab: use const');
  assert.equal(note.done, false);
});

test('discussionToNotes maps file-level and general comments to todos', () => {
  const items = itemsFromFiles(parseDiff(MR_DIFF), 'pr');
  const fileNote = inlineDiffNote({
    id: 11,
    username: 'bob',
    body: 'add types',
    positionType: 'file',
    newLine: null,
  });
  const notes = discussionToNotes(
    [
      { notes: [fileNote] },
      {
        notes: [
          {
            author: { username: 'carol' },
            body: 'Looks good overall',
            system: false,
          },
          {
            author: { username: 'carol' },
            body: '  ',
            system: false,
          },
        ],
      },
      {
        notes: [
          {
            author: { username: 'dave' },
            body: 'Please add tests',
            system: false,
          },
        ],
      },
    ],
    items,
  );
  assert.equal(notes.blockTasks.length, 0);
  assert.equal(notes.tasks.length, 3);
  assert.equal(notes.tasks[0].file, 'lib/parser.js');
  assert.match(notes.tasks[0].text, /add types/);
  assert.equal(notes.tasks[1].file, 'merge request');
  assert.match(notes.tasks[1].text, /Looks good overall/);
  assert.match(notes.tasks[2].text, /Please add tests/);
});

test('discussionToNotes skips system notes', () => {
  const items = itemsFromFiles(parseDiff(MR_DIFF), 'pr');
  const notes = discussionToNotes(
    [
      {
        notes: [
          {
            author: { username: 'alice' },
            body: 'assigned to bob',
            system: true,
          },
        ],
      },
    ],
    items,
  );
  assert.deepEqual(notes, { blockTasks: [], tasks: [] });
});

test('discussionToNotes marks resolved inline comments done', () => {
  const items = itemsFromFiles(parseDiff(MR_DIFF), 'pr');
  const notes = discussionToNotes(
    [{ notes: [inlineDiffNote({ resolved: true })] }],
    items,
  );
  assert.equal(notes.blockTasks[0].done, true);
  assert.equal(notes.blockTasks[0].text, '@alice review at gitlab: use const');
});

test('discussionToNotes maps a later hunk block by new line', () => {
  const item0 = {
    origin: 'pr',
    file: { newPath: 'a.js', oldPath: 'a.js' },
    hunk: {
      oldStart: 1,
      oldCount: 5,
      newStart: 1,
      newCount: 5,
      header: '@@ -1,5 +1,5 @@',
      lines: [
        { type: 'ctx', text: 'keep', noNl: false, blockId: null },
        { type: 'del', text: 'a', noNl: false, blockId: 0 },
        { type: 'add', text: 'b', noNl: false, blockId: 0 },
        { type: 'ctx', text: 'mid', noNl: false, blockId: null },
        { type: 'del', text: 'c', noNl: false, blockId: 1 },
        { type: 'add', text: 'd', noNl: false, blockId: 1 },
      ],
    },
    blockId: 0,
  };
  const item1 = { ...item0, blockId: 1 };
  const notes = discussionToNotes(
    [
      {
        notes: [
          inlineDiffNote({
            path: 'a.js',
            body: 'rename d',
            newLine: 4,
          }),
        ],
      },
    ],
    [item0, item1],
  );
  assert.equal(notes.blockTasks.length, 1);
  assert.equal(notes.blockTasks[0].blockId, 1);
});

test('discussionToNotes skips empty bodies and out of scope paths', () => {
  const items = itemsFromFiles(parseDiff(MR_DIFF), 'pr');
  const notes = discussionToNotes(
    [
      { notes: [inlineDiffNote({ id: 1, username: 'a', body: '  ' })] },
      {
        notes: [
          inlineDiffNote({
            id: 2,
            username: 'a',
            body: 'readme nit',
            path: 'README.md',
            newLine: 1,
          }),
        ],
      },
      {
        notes: [
          inlineDiffNote({
            id: 3,
            username: 'a',
            body: 'parser nit',
          }),
        ],
      },
      {
        notes: [
          {
            author: { username: 'b' },
            body: 'please add tests',
            system: false,
          },
        ],
      },
    ],
    items,
    ['lib'],
  );
  assert.equal(notes.blockTasks.length, 1);
  assert.match(notes.blockTasks[0].text, /parser nit/);
  assert.equal(notes.tasks.length, 1);
  assert.match(notes.tasks[0].text, /please add tests/);
});

test('loadMergeRequest imports review discussion', async () => {
  const fetch = mockFetch(MR_JSON, MR_DIFF, 200, {
    discussions: [
      { notes: [inlineDiffNote({ resolved: true })] },
      {
        notes: [
          {
            author: { username: 'carol' },
            body: 'Looks good overall',
            system: false,
          },
        ],
      },
      {
        notes: [
          {
            author: { username: 'dave' },
            body: 'Please add tests',
            system: false,
          },
        ],
      },
    ],
  });
  const loaded = await loadMergeRequest(MR, { fetch, token: '' });
  assert.equal(loaded.imported.blockTasks.length, 1);
  assert.equal(loaded.imported.blockTasks[0].done, true);
  assert.match(loaded.imported.blockTasks[0].text, /use const/);
  assert.equal(loaded.imported.tasks.length, 2);
});

test('discussionToNotes falls back to a todo when unmatched', () => {
  const items = itemsFromFiles(parseDiff(MR_DIFF), 'pr');
  const notes = discussionToNotes(
    [
      {
        notes: [
          inlineDiffNote({
            body: 'orphan',
            newLine: 99,
          }),
        ],
      },
    ],
    items,
  );
  assert.equal(notes.blockTasks.length, 0);
  assert.equal(notes.tasks.length, 1);
  assert.equal(notes.tasks[0].file, 'lib/parser.js');
  assert.match(notes.tasks[0].text, /orphan/);
});

test('loadMergeRequest abort during discussion does not fallback', async () => {
  const ac = new AbortController();
  const base = mockFetch(MR_JSON, MR_DIFF);
  const fetchImpl = async (url, init) => {
    if (`${url}`.includes('/discussions')) {
      const error = new Error('fetch failed');
      error.code = 'ECONNRESET';
      throw error;
    }
    return base(url, init);
  };
  const pending = loadMergeRequest(MR, {
    fetch: fetchImpl,
    token: '',
    retry: { attempts: 3, delayMs: 30_000 },
    signal: ac.signal,
  });
  await new Promise((resolve) => {
    setTimeout(resolve, 20);
  });
  ac.abort();
  await assert.rejects(pending, { name: 'AbortError' });
});

test('loadMergeRequest still opens when discussion import fails', async () => {
  const base = mockFetch(MR_JSON, MR_DIFF);
  const fetchImpl = async (url, init) => {
    if (`${url}`.includes('/discussions')) {
      return jsonResponse(500, { message: 'boom' });
    }
    return base(url, init);
  };
  const loaded = await loadMergeRequest(MR, {
    fetch: fetchImpl,
    token: '',
    retry: { attempts: 1 },
  });
  assert.equal(loaded.change.number, 123);
  assert.deepEqual(loaded.imported, { blockTasks: [], tasks: [] });
});

test('parseGitlabIssueUrl reads gitlab issue URLs', () => {
  const urls = [
    'https://gitlab.com/acme/app/-/issues/12',
    'https://gitlab.com/acme/app/-/issues/12/',
    'https://www.gitlab.com/acme/app/-/issues/12',
    'http://gitlab.com/acme/app/-/issues/12',
    'gitlab.com/acme/app/-/issues/12',
    'https://gitlab.com/acme/app/issues/12',
    'https://gitlab.com/acme/app/-/issues/12#note_9',
  ];
  for (const url of urls) {
    const parsed = parseGitlabIssueUrl(url);
    assert.equal(parsed.host, 'gitlab.com', url);
    assert.equal(parsed.project, 'acme/app', url);
    assert.equal(parsed.number, 12, url);
    assert.match(parsed.origin, /^https?:\/\/gitlab\.com$/, url);
  }
});

test('parseGitlabIssueUrl reads nested groups and self-hosted hosts', () => {
  const nested = parseGitlabIssueUrl(
    'https://gitlab.example.com/group/sub/app/-/issues/9',
  );
  assert.deepEqual(nested, {
    host: 'gitlab.example.com',
    project: 'group/sub/app',
    number: 9,
    origin: 'https://gitlab.example.com',
  });
});

test('parseGitlabIssueUrl rejects non issue URLs', () => {
  const urls = [
    '',
    'lib/parser.js',
    'https://gitlab.com/acme/app',
    'https://gitlab.com/acme/app/-/merge_requests/12',
    'https://gitlab.com/acme/app/-/issues',
    'https://github.com/acme/app/issues/12',
    'https://gitlab.com/acme/app/-/issues/0',
  ];
  for (const url of urls) {
    assert.equal(parseGitlabIssueUrl(url), null, url);
  }
});

test('loadGitlabIssue imports the title, description, and notes', async () => {
  const notes = [
    { author: { username: 'bob' }, body: '  seen  ', system: false },
    {
      author: { username: 'git' },
      body: 'changed the description',
      system: true,
    },
    { author: { username: 'cara' }, body: '   ', system: false },
  ];
  const fetch = glIssueFetch(GL_ISSUE_JSON, notes);
  const loaded = await loadGitlabIssue(GL_ISSUE, {
    cwd: '/repo',
    fetch,
    token: 'secret',
  });
  assert.deepEqual(loaded.items, []);
  assert.equal(loaded.sourceLabel, '#12');
  assert.equal(loaded.change.source, 'issue');
  assert.equal(loaded.change.repository, 'acme/app');
  assert.equal(loaded.change.url, GL_ISSUE_JSON['web_url']);
  assert.equal(loaded.imported.tasks.length, 1);
  assert.match(loaded.imported.tasks[0].text, /^@alice at gitlab: Add import/);
  assert.match(loaded.imported.tasks[0].text, /from the cli/);
  assert.equal(
    loaded.imported.tasks[0].text.endsWith(
      '\nIssue: https://gitlab.com/acme/app/-/issues/12',
    ),
    true,
  );
  assert.equal(loaded.imported.tasks[0].done, false);
  const { issue } = loaded.imported.tasks[0];
  assert.equal(issue.title, 'Add import');
  assert.equal(issue.body, 'from the cli');
  assert.equal(issue.author, 'alice');
  assert.equal(issue.host, 'gitlab');
  assert.deepEqual(issue.comments, [{ author: 'bob', body: 'seen' }]);
  const noteCall = fetch.calls.find((call) => call.url.includes('/notes'));
  assert.match(noteCall.url, /\/projects\/acme%2Fapp\/issues\/12\/notes/);
  assert.equal(fetch.calls[0].auth, 'secret');
});

test('loadGitlabIssue marks a closed issue done', async () => {
  const closed = { ...GL_ISSUE_JSON, state: 'closed', description: '' };
  const fetch = glIssueFetch(closed, []);
  const loaded = await loadGitlabIssue(GL_ISSUE, {
    fetch,
    token: '',
  });
  assert.equal(loaded.imported.tasks.length, 1);
  assert.equal(loaded.imported.tasks[0].done, true);
});

test('parseGitlabIssueListUrl reads a repo and an issue list', () => {
  const urls = [
    'https://gitlab.com/acme/app',
    'https://gitlab.com/acme/app/',
    'https://gitlab.com/acme/app.git',
    'https://gitlab.com/group/sub/app/-/issues',
    'https://gitlab.com/acme/app/issues/',
    'gitlab.com/acme/app/-/issues?state=opened',
  ];
  for (const url of urls) {
    const parsed = parseGitlabIssueListUrl(url);
    assert.equal(parsed.list, true, url);
    assert.equal(parsed.host, 'gitlab.com', url);
    assert.match(parsed.project, /app$/, url);
    assert.match(parsed.origin, /^https?:\/\/gitlab\.com$/, url);
  }
  const nested = parseGitlabIssueListUrl(
    'https://gitlab.example.com/group/sub/app',
  );
  assert.equal(nested.project, 'group/sub/app');
  assert.equal(nested.origin, 'https://gitlab.example.com');
});

test('parseGitlabIssueListUrl rejects other gitlab URLs', () => {
  const urls = [
    '',
    'lib/parser.js',
    'https://gitlab.com/acme',
    'https://gitlab.com/acme/app/-/issues/12',
    'https://gitlab.com/acme/app/-/merge_requests/12',
    'https://gitlab.com/acme/app/-/blob/main/README.md',
    'https://github.com/acme/app/issues',
  ];
  for (const url of urls) {
    assert.equal(parseGitlabIssueListUrl(url), null, url);
  }
});

test('loadGitlabIssue imports every open issue from a list', async () => {
  const open = {
    iid: 31,
    title: 'Support conflict resolution',
    description: 'when a rebase stops',
    state: 'opened',
    author: { username: 'ScriptHound' },
  };
  const closed = {
    iid: 2,
    title: 'Old',
    description: 'done',
    state: 'closed',
    author: { username: 'alice' },
  };
  const later = {
    iid: 129,
    title: 'Line numbers',
    description: '',
    state: 'opened',
    author: { username: 'ScriptHound' },
  };
  const notes = {
    31: [
      { author: { username: 'cara' }, body: 'agree', system: false },
      { author: { username: 'git' }, body: 'changed', system: true },
    ],
    129: [],
  };
  const calls = [];
  const fetchImpl = async (url) => {
    const href = `${url}`;
    calls.push(href);
    const note = /issues\/(\d+)\/notes/.exec(href);
    if (note) return jsonResponse(200, notes[note[1]] ?? []);
    return jsonResponse(200, [later, closed, open]);
  };
  const loaded = await loadGitlabIssue(
    {
      host: GL_ISSUE.host,
      project: GL_ISSUE.project,
      origin: GL_ISSUE.origin,
      list: true,
    },
    { fetch: fetchImpl, token: '' },
  );
  assert.match(calls[0], /\/projects\/acme%2Fapp\/issues\?/);
  assert.match(calls[0], /state=opened/);
  assert.equal(loaded.sourceLabel, 'acme/app');
  assert.equal(loaded.imported.tasks.length, 2);
  const texts = loaded.imported.tasks.map((task) => task.text);
  assert.match(texts[0], /^@ScriptHound at gitlab: Line numbers/);
  assert.equal(
    texts[0].endsWith('\nIssue: https://gitlab.com/acme/app/-/issues/129'),
    true,
  );
  assert.match(texts[1], /^@ScriptHound at gitlab: Support conflict/);
  assert.equal(
    texts[1].endsWith('\nIssue: https://gitlab.com/acme/app/-/issues/31'),
    true,
  );
  assert.deepEqual(loaded.imported.tasks[1].issue.comments, [
    { author: 'cara', body: 'agree' },
  ]);
  assert.equal(
    texts.some((text) => text.includes('Old')),
    false,
  );
  assert.equal(
    calls.some((href) => href.includes('/issues/2/')),
    false,
  );
});

test('loadGitlabIssue maps 404 to a not found error', async () => {
  const fetch = glIssueFetch({ message: '404 Not found' }, [], 404);
  await assert.rejects(
    () => loadGitlabIssue(GL_ISSUE, { fetch, token: '' }),
    /GitLab issue not found/,
  );
});

test('a project without a scheme needs a host named gitlab', () => {
  const bare = parseGitlabIssueListUrl('gitlab.example.com/acme/app');
  assert.equal(bare.host, 'gitlab.example.com');
  for (const text of ['docs.old/a/b', 'MyApp.Core/Services/User.cs']) {
    assert.equal(parseGitlabIssueListUrl(text), null, text);
  }
});

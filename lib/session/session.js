'use strict';

const { relInside } = require('../common/utilities.js');
const { renderFrame } = require('../render/render.js');
const { decodeChunk } = require('../input/keys.js');
const review = require('../review/review.js');
const { AUTOSAVE_MS, hasNotes, ReviewController } = review;
const { makeTaskItem, posixRel } = require('../common/files.js');
const { sessionCapabilities } = require('../source/source.js');
const { LIST_PANES } = require('../input/actions.js');
const { Terminal, Progress, LEAVE_TERM } = require('./terminal.js');
const { LoadCoordinator, Lifecycle, FileReads } = require('./lifecycle.js');
const { ItemCollection } = require('./items.js');
const { Navigation } = require('./navigation.js');
const { UpdateCoordinator } = require('./update.js');
const { Composer } = require('./compose.js');
const { OpsRunner } = require('./ops.js');
const { CommitController } = require('./commit.js');
const { BranchController } = require('./branches.js');
const { NpmController } = require('./npm.js');
const { PackageController } = require('./packages.js');
const { AgentsController } = require('./agents.js');
const view = require('./view.js');
const filesPane = require('./files-pane.js');
const dispatch = require('./dispatch.js');
const { dispatchAction, confirmChoice, handleEvent } = dispatch;
const { Dashboard } = require('./dashboard.js');
const { Workspace } = require('./workspace.js');
const { WorktreeController } = require('./worktrees.js');

const COMPOSE_FINISH = {
  commit: (ui) => ui.commits.finishGitCommit(),
  branch: (ui) => ui.gitBranches.finishCreateBranch(),
  worktree: (ui) => ui.worktrees.finishAdd(),
  npm: (ui) => ui.npm.finishEdit(),
  package: (ui) => ui.packages.finishAdd(),
};

const PROGRESS_MS = 160;
const QUIT_WAIT_MS = 3000;
const ESCAPE_MS = 50;

const NAV_FIELDS = [
  'pane',
  'index',
  'fileCursor',
  'branchCursor',
  'commitCursor',
  'npmCursor',
  'scroll',
  'reviewPath',
  'fileScope',
  'unitLine',
  'selection',
  'tasksOpen',
  'tasksFocus',
];

const COMPOSER_FIELDS = [
  'editor',
  'composeKind',
  'commitKind',
  'composeTaskId',
  'templateIndex',
  'templateFocus',
];

const bindAccessors = (target, owner, names) => {
  for (const name of names) {
    Object.defineProperty(target, name, {
      configurable: true,
      enumerable: true,
      get: () => owner[name],
      set: (value) => {
        owner[name] = value;
      },
    });
  }
};

const bindGetters = (target, owner, names) => {
  for (const name of names) {
    Object.defineProperty(target, name, {
      configurable: true,
      enumerable: true,
      get: () => owner[name],
    });
  }
};

const isPointerMove = (event) =>
  event.type === 'mouse' && event.kind === 'move';

const assignOptions = (session, options) => {
  session.repo = options.repo;
  session.cwd = options.cwd;
  session.paths = options.paths ?? [];
  session.stdin = options.stdin ?? null;
  session.stdout = options.stdout;
  session.proc = options.proc ?? process;
  session.color = options.color ?? true;
  session.rev = options.rev ?? null;
  session.revShort = '';
  session.sourceLabel = options.sourceLabel ?? '';
  session.repoName = options.repoName ?? '';
  session.change = options.change ?? null;
  session.forceNewReview = options.newReview === true;
  session.readOnly = options.readOnly === true;
  session.capabilities = sessionCapabilities(options);
  session.audit = options.audit === true;
  session.outdatedMap = options.outdatedMap;
  session.auditMap = options.auditMap;
  session.updateOpts = options.update;
  session.dashboardHome = options.startPane === 'dashboard';
  session.workspaceRoot = options.workspace ? options.workspace.root : '';
  session.workspaceInfo = options.workspace ?? null;
  session.loadPullRequest = options.loadPullRequest ?? null;
  session.loadMergeRequest = options.loadMergeRequest ?? null;
  session.loadGithubIssue = options.loadGithubIssue ?? null;
  session.loadGitlabIssue = options.loadGitlabIssue ?? null;
  session.fetchImpl = options.fetch ?? null;
};

const assignParts = (session, options) => {
  const { stdin, stdout, proc } = session;
  session.term = new Terminal({ stdin, stdout, proc });
  session.loader = new LoadCoordinator();
  session.collection = new ItemCollection();
  session.nav = new Navigation({ startPane: options.startPane ?? 'files' });
  session.review = new ReviewController();
  const tick = () => session.tickProgress();
  session.progress = new Progress(session.term, tick, PROGRESS_MS);
  session.updater = new UpdateCoordinator(session);
  session.composer = new Composer(session);
  session.ops = new OpsRunner(session);
  session.reads = new FileReads(session);
  session.commits = new CommitController(session);
  session.gitBranches = new BranchController(session);
  session.npm = new NpmController(session);
  session.packages = new PackageController(session);
  session.agents = new AgentsController(session);
  session.dashboard = new Dashboard(session);
  session.workspace = new Workspace(session);
  const infoOf = () => session.treesInfo;
  session.trees = new Workspace(session, { pane: 'branches', infoOf });
  session.worktrees = new WorktreeController(session);
  session.lifecycle = new Lifecycle(session);
};

const bindFields = (session) => {
  bindAccessors(session, session.nav, NAV_FIELDS);
  bindAccessors(session, session.composer, COMPOSER_FIELDS);
  bindAccessors(session, session.loader, ['pendingExtras']);
  bindGetters(session, session.loader, ['didLoad']);
  bindAccessors(session, session.collection, ['items']);
  bindGetters(session, session.collection, ['dismissed']);
  bindGetters(session, session.updater, ['installPromise']);
  bindAccessors(session, session.ops, ['gitBusy', 'busy']);
  bindAccessors(session, session.gitBranches, ['branches']);
  bindGetters(session, session.term, ['lastFrame', 'lastSize']);
};

class Session {
  constructor(options) {
    assignOptions(this, options);
    assignParts(this, options);
    bindFields(this);
    this.resetState();
  }

  get notes() {
    return this.review.store;
  }

  // The repository that is open, or the folder reslop started in
  get root() {
    return this.top || this.cwd;
  }

  // package.json, plans, and runs. A package of a monorepo is its own
  // project inside the git repository
  get projectRoot() {
    return this.project || this.root;
  }

  getSize() {
    const width = this.stdout.columns ?? 80;
    const height = this.stdout.rows ?? 24;
    return { width, height };
  }

  resetState() {
    this.collection.reset();
    this.nav.reset();
    this.review.reset();
    this.composer.reset();
    this.ops.reset();
    this.reads.reset();
    this.gitBranches.reset();
    this.commits.reset();
    this.npm.reset();
    this.agents.reset();
    this.dashboard.reset();
    this.workspace.reset();
    this.worktrees.reset();
    this.trees.reset();
    this.treesInfo = null;
    this.top = this.cwd;
    this.project = '';
    this.projectPrefix = '';
    this.branch = '';
    this.repositoryUrl = '';
    this.status = '';
    this.layout = 'unified';
    this.lineNumbers = false;
    this.done = false;
    this.exitCode = 0;
    this.mode = 'review';
    this.quitWarning = '';
    this.clearDrop();
    this.tasksItem = makeTaskItem();
    this.progressFrame = 0;
    this.emptyReview = false;
    this.loadError = null;
    this.uiOpen = false;
    this.finishReadLoop = null;
    this.lifecycle.stopWatch();
    this.lifecycle.clearNpmExtras();
    this.term.resetCache();
    this.loader.reset();
    this.updater.reset();
    this.progress.clear();
  }

  async ensureRepo() {
    if (!this.repo.toplevel) return;
    this.top = await this.repo.toplevel(this.cwd);
  }

  load() {
    return this.lifecycle.load();
  }

  loadReady() {
    return this.lifecycle.loadReady();
  }

  openLoad() {
    return this.lifecycle.openLoad();
  }

  refreshFromRepo(options) {
    return this.lifecycle.refreshFromRepo(options);
  }

  reloadAfterChange(afterLoad) {
    this.lifecycle.reloadAfterChange(afterLoad);
  }

  ignoreWatch(ms) {
    this.lifecycle.ignoreWatch(ms);
  }

  paint() {
    if (this.uiOpen) this.draw();
  }

  draw() {
    if (this.term.disposed) return;
    const size = this.getSize();
    const frame = renderFrame(this.view(), {
      width: size.width,
      height: size.height,
      color: this.color,
    });
    if (LIST_PANES.includes(this.pane)) {
      this.nav.listScroll = frame.listScroll;
    }
    if (typeof frame.folderScroll === 'number') {
      this.nav.folderScroll = frame.folderScroll;
    }
    const menuScroll = frame.menuScroll;
    if (this.agents.pick && typeof menuScroll === 'number') {
      this.agents.pick.scroll = menuScroll;
    }
    const planPick = this.composer.tasks.planPick;
    if (planPick && typeof menuScroll === 'number') {
      planPick.scroll = menuScroll;
    }
    if (typeof frame.runScroll === 'number') {
      const panel = this.pane === 'npm' ? this.npm : this.agents;
      panel.runScroll = frame.runScroll;
    }
    if (typeof frame.gridCols === 'number') {
      const tiles = this.nav.pane === 'branches' ? this.trees : this.workspace;
      tiles.cols = frame.gridCols;
    }
    if (this.nav.tasksOpen) this.nav.scroll = frame.scroll;
    const editScroll = frame.cursor && frame.cursor.scroll;
    if (this.editor && typeof editScroll === 'number') {
      this.editor.scrollCol = editScroll;
    }
    // The task box of the agents screen shows its caret only when focused
    const onAgents = this.pane === 'agents' && this.mode === 'review';
    const typing = this.mode === 'compose' || onAgents;
    this.term.paint(frame, size, typing ? frame.cursor : null);
    this.scheduleAutosave();
    this.dashboard.afterDraw();
    this.workspace.afterDraw();
    this.trees.afterDraw();
  }

  scheduleAutosave() {
    if (!this.finishReadLoop) return;
    const dirty = this.notes && this.notes.dirty;
    if (!dirty && this.composeKind === null) return;
    this.term.later('save', () => this.autosave(), AUTOSAVE_MS);
  }

  view() {
    return view.view(this);
  }

  fileList() {
    return view.fileList(this);
  }

  current() {
    return this.nav.current(this.items, this.tasksItem);
  }

  fileCursorEntry() {
    return filesPane.fileCursorEntry(this);
  }

  clampIndex() {
    filesPane.clampIndex(this);
  }

  syncReviewPath() {
    filesPane.syncReviewPath(this);
  }

  syncFileCursor() {
    filesPane.syncFileCursor(this);
  }

  showFiles() {
    filesPane.showFiles(this);
  }

  dispatch(action) {
    dispatchAction(this, action);
  }

  confirmChoice(key) {
    confirmChoice(this, key);
  }

  handleEvent(event) {
    if (!this.ops.defer(event)) handleEvent(this, event);
  }

  finishInput() {
    if (this.finishReadLoop) this.finishReadLoop();
  }

  // Says whether the chunk held only mouse motion, which paints by itself
  pushInput(text) {
    this.term.cancel('input-escape');
    const decoded = decodeChunk(text, this.term.carry);
    this.term.carry = decoded.carry;
    const { events } = decoded;
    const onlyMoves = events.length > 0 && events.every(isPointerMove);
    for (const event of events) {
      this.handleEvent(event);
      if (this.done) return false;
    }
    if (this.term.carry === '\x1b') {
      this.term.later(
        'input-escape',
        () => {
          this.term.carry = '';
          this.handleEvent({ type: 'key', key: 'escape' });
          if (this.done) return void this.finishInput();
          this.paint();
        },
        ESCAPE_MS,
        { ref: true },
      );
    }
    return onlyMoves;
  }

  initReview() {
    this.review.init(this.projectRoot, new Date(), {
      forceNew: this.forceNewReview,
    });
  }

  flushReview(force) {
    const result = this.review.flush(force === true);
    if (!result.ok) {
      this.status = result.error.message;
      return false;
    }
    // A write merges the disk first; with nothing written, a change made
    // on disk is still to be read
    if (result.wrote) this.lifecycle.noteReviewStamp();
    return result.wrote;
  }

  runComposeCommand(result) {
    const finish = result && COMPOSE_FINISH[result.kind];
    if (finish) finish(this);
  }

  selectTemplate(index) {
    this.runComposeCommand(this.composer.templates.selectTemplate(index));
  }

  autosave() {
    this.composer.autosave();
  }

  // A package of a monorepo is the `project` inside the repository `top`:
  // git stays at `top` and the review is limited to `projectPrefix`
  retarget({ cwd, top, repoName, pane, project }) {
    this.lifecycle.stopWatch();
    this.dashboard.stop();
    this.loader.reset();
    this.cwd = cwd;
    if (top) this.top = top;
    this.project = project || '';
    const inside = this.project ? relInside(this.top, this.project) : '';
    this.projectPrefix = posixRel(inside);
    this.paths = this.projectPrefix ? [this.projectPrefix] : [];
    this.repoName = repoName;
    this.branch = '';
    this.repositoryUrl = '';
    this.rev = null;
    this.revShort = '';
    this.change = null;
    this.dashboardHome = pane === 'dashboard';
    this.collection.reset();
    this.reads.reset();
    this.review.reset();
    this.npm.retarget();
    this.agents.retarget();
    this.clearDrop();
    this.nav.pane = pane;
    this.nav.tasksOpen = false;
    this.nav.scroll = 0;
    this.nav.clearSelection();
    this.status = '';
  }

  childWarning() {
    const tests = this.npm && this.npm.running === true;
    const agents = this.agents && this.agents.runningCount() > 0;
    if (tests && agents) return ' exit will terminate tests and agents';
    if (agents) return ' exit will terminate agents';
    if (tests) return ' exit will terminate tests';
    return '';
  }

  stopChildren() {
    if (this.npm) this.npm.stopAll();
    if (this.agents) this.agents.killAll();
  }

  // A quick repo write still running lands first, so it is not left half done
  exitNow() {
    if (this.done || !this.ops.unlanded()) return void this.finishExit();
    const exit = async () => {
      await this.ops.landed(QUIT_WAIT_MS);
      this.finishExit();
    };
    this.ops.hold(exit());
  }

  finishExit() {
    this.flushReview();
    this.done = true;
    this.exitCode = 0;
  }

  onQuit() {
    const composer = this.composer;
    if (this.mode === 'compose' && composer.writesDisk()) {
      const quit = async () => {
        await composer.writeAndClose();
        this.onQuit();
      };
      return void this.ops.hold(quit());
    }
    if (this.mode === 'compose') {
      composer.commitCompose();
      composer.closeCompose();
    }
    const warning = this.childWarning();
    if (warning) {
      this.quitWarning = warning;
      this.mode = 'confirmQuit';
      this.status = '';
      return;
    }
    this.exitNow();
  }

  confirmQuit() {
    this.stopChildren();
    this.exitNow();
  }

  cancelQuit() {
    this.quitWarning = '';
    this.mode = 'review';
    this.status = '';
  }

  // Asks before something is dropped, `drop` does it after a yes
  askDrop(name, drop, mode = 'confirmDrop') {
    this.dropName = name;
    this.pendingDrop = drop;
    this.mode = mode;
    this.status = '';
  }

  clearDrop() {
    this.dropName = '';
    this.pendingDrop = null;
  }

  confirmDrop() {
    const drop = this.pendingDrop;
    this.clearDrop();
    this.mode = 'review';
    if (drop) drop();
  }

  cancelDrop() {
    this.clearDrop();
    this.mode = 'review';
    this.status = '';
  }

  startProgress() {
    this.progress.start('busy');
  }

  stopProgress() {
    this.progress.stop('busy');
  }

  tickProgress() {
    this.progressFrame += 1;
    this.npm.pollRecorded();
    this.paint();
  }

  openUpdate() {
    return this.updater.open();
  }

  async startUi() {
    const empty = !this.items.length;
    const notes = this.notes && hasNotes(this.notes);
    const worktree = !this.rev && !this.change;
    if (this.didLoad && empty && !notes && !worktree) {
      this.emptyReview = true;
      return 0;
    }
    this.uiOpen = true;
    this.term.enter();
    try {
      if (this.nav.pane === 'repos') this.workspace.start();
      this.openLoad();
      // Populate the agent model cache while the initial screen is loading.
      // Opening the Agents pane can then use the cache instead of being the
      // first place that asks each agent for its models.
      void this.agents.loadModels();
      this.openUpdate();
      this.draw();
      await this.readLoop();
    } finally {
      this.uiOpen = false;
      await this.term.close();
      this.loader.abort();
      if (this.installPromise) {
        try {
          await this.installPromise;
        } catch {
          // ignore install errors after the UI closes
        }
      }
    }
    return this.exitCode;
  }

  readLoop() {
    return new Promise((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        this.lifecycle.stopWatch();
        this.dashboard.stop();
        this.workspace.stop();
        this.trees.stop();
        this.term.stopListening();
        this.progress.clear();
        this.term.clearTimers();
        this.finishReadLoop = null;
        resolve();
      };
      this.finishReadLoop = finish;
      if (this.done) {
        finish();
        return;
      }
      const onData = (chunk) => {
        const onlyMoves = this.pushInput(this.term.decode(chunk));
        if (this.done) return void finish();
        if (!onlyMoves) this.draw();
      };
      this.term.startListening({ onData, onResize: () => this.draw() });
      this.lifecycle.startWatch();
      if (this.dashboardHome) this.dashboard.start();
      if (this.nav.pane === 'repos') this.workspace.start();
    });
  }
}

module.exports = { LEAVE_TERM, Session };

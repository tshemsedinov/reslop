'use strict';

const { delay } = require('metautil');

const { errorMessage } = require('../common/utilities.js');
const { npmBusyKind } = require('./items.js');

const QUIET_KIND = ['staged', 'unstaged'];
const POLL_MS = 5;

const showsBusy = (kind) => Boolean(kind) && !QUIET_KIND.includes(kind);

class ChangeQueue {
  constructor(ui, runner) {
    this.ui = ui;
    this.runner = runner;
    this.jobs = [];
    this.head = 0;
    this.epoch = 0;
    this.draining = false;
    this.pumpQueued = false;
    this.holding = false;
    this.long = false;
    this.resume = null;
    this.reloading = false;
  }

  noteFree() {
    const resume = this.resume;
    this.resume = null;
    if (resume) resume();
  }

  dropJobs() {
    this.jobs = [];
    this.head = 0;
  }

  reset() {
    this.epoch += 1;
    this.dropJobs();
    this.draining = false;
    this.pumpQueued = false;
    this.holding = false;
    this.long = false;
    this.reloading = false;
    this.noteFree();
  }

  armBusy(kind) {
    if (!showsBusy(kind)) return;
    this.ui.status = '';
    this.ui.progressFrame = 0;
    this.runner.setBusy(kind);
  }

  waitTurn() {
    if (!this.runner.gitBusy || this.holding) return Promise.resolve();
    return new Promise((resolve) => {
      this.resume = resolve;
    });
  }

  hasPendingBusy() {
    const { jobs, head } = this;
    for (let i = head; i < jobs.length; i++) {
      if (showsBusy(jobs[i].kind)) return true;
    }
    return false;
  }

  releaseHold() {
    this.holding = false;
    this.runner.gitBusy = false;
    this.noteFree();
  }

  startReload() {
    const { ui } = this;
    this.reloading = true;
    ui.reloadAfterChange(() => {
      this.reloading = false;
      ui.paint();
    });
  }

  async takeJob(stamp) {
    const job = this.jobs[this.head];
    this.head += 1;
    this.long = showsBusy(job.kind);
    this.armBusy(job.kind);
    try {
      await job.write(this.ui.top);
    } catch (error) {
      if (stamp !== this.epoch) return 'stale';
      this.ui.status = error.message;
      return 'fail';
    }
    if (stamp !== this.epoch) return 'stale';
    if (job.done) this.ui.status = job.done;
    if (!this.hasPendingBusy()) this.runner.clearBusy();
    return job.reload ? 'reload' : 'ok';
  }

  // Only writes that land in milliseconds are queued or running: none shows
  // a spinner and none waits behind a long git operation
  quick() {
    const working = this.draining || this.pumpQueued;
    if (!working || this.long || this.hasPendingBusy()) return false;
    return this.holding || !this.runner.gitBusy;
  }

  schedule() {
    if (this.draining || this.pumpQueued) return;
    this.pumpQueued = true;
    queueMicrotask(() => {
      this.pumpQueued = false;
      this.runner.track(this.run());
    });
  }

  finish(stamp, needReload) {
    if (stamp !== this.epoch) return;
    this.draining = false;
    this.releaseHold();
    if (this.head < this.jobs.length) return void this.schedule();
    this.dropJobs();
    if (needReload) this.startReload();
    else this.ui.paint();
  }

  async run() {
    const stamp = this.epoch;
    this.draining = true;
    if (this.runner.gitBusy && !this.holding) await this.waitTurn();
    if (stamp !== this.epoch) return;
    this.holding = true;
    this.runner.gitBusy = true;
    let needReload = false;
    while (this.head < this.jobs.length) {
      const result = await this.takeJob(stamp);
      if (result === 'stale') return;
      if (result === 'fail') {
        needReload = true;
        this.dropJobs();
        break;
      }
      if (result === 'reload') needReload = true;
    }
    this.finish(stamp, needReload);
  }

  enqueue(job) {
    this.runner.writeEpoch += 1;
    if (this.reloading) {
      this.ui.loader.bump();
      this.reloading = false;
      job.reload = true;
    }
    this.jobs.push(job);
    this.armBusy(job.kind);
    this.schedule();
  }
}

class OpsRunner {
  constructor(ui) {
    this.ui = ui;
    this.gitBusy = false;
    this.busy = '';
    this.writeEpoch = 0;
    this.pending = new Set();
    this.writing = Promise.resolve();
    this.writers = 0;
    this.holds = 0;
    this.held = [];
    this.queue = new ChangeQueue(ui, this);
  }

  track(promise) {
    const settled = () => this.pending.delete(promise);
    this.pending.add(promise);
    promise.then(settled, settled);
    return promise;
  }

  exclusive(write) {
    this.writeEpoch += 1;
    const start = async () => write(this.ui.top);
    const turn = this.writers ? this.writing.then(start) : start();
    const release = () => {
      this.writers -= 1;
    };
    this.writers += 1;
    this.writing = turn.then(release, release);
    return turn;
  }

  // Stages one item in its turn. An install can run for minutes, so it gets
  // the lock to take around its own file and index steps instead
  add(item) {
    const { repo, top } = this.ui;
    const locked = (write) => this.exclusive(write);
    if (npmBusyKind(item)) return repo.add(top, item, { locked });
    return locked((root) => repo.add(root, item));
  }

  unstage(item) {
    return this.exclusive((top) => this.ui.repo.unstage(top, item));
  }

  // Input that arrives while a read is held waits for it, so keys keep order
  hold(reading) {
    const held = async () => {
      let value = undefined;
      try {
        value = await reading;
      } catch (error) {
        this.ui.status = errorMessage(error);
      }
      this.holds -= 1;
      if (!this.holds) this.resume();
      return value;
    };
    this.holds += 1;
    return this.track(held());
  }

  defer(event) {
    if (!this.holds) return false;
    this.held.push(event);
    return true;
  }

  resume() {
    const { ui, held } = this;
    while (held.length && !this.holds && !ui.done) ui.handleEvent(held.shift());
    if (ui.done) return void ui.finishInput();
    ui.composer.tasks.settle();
    ui.paint();
  }

  unlanded() {
    return this.writers > 0 || this.queue.quick();
  }

  // Waits for quick repo writes to land, but never longer than the limit
  async landed(limit) {
    const deadline = Date.now() + limit;
    while (this.unlanded() && Date.now() < deadline) await delay(POLL_MS);
  }

  async idle() {
    await Promise.resolve();
    while (this.pending.size || this.queue.pumpQueued) {
      await Promise.allSettled([...this.pending]);
    }
  }

  setBusy(kind) {
    this.busy = kind;
    this.ui.startProgress();
  }

  clearBusy() {
    this.busy = '';
    this.ui.stopProgress();
  }

  reset() {
    this.gitBusy = false;
    this.busy = '';
    this.held.length = 0;
    this.queue.reset();
  }

  finishBusy(done, after) {
    const { ui } = this;
    if (ui.done) return void ui.paint();
    if (!ui.status && after) after();
    if (!ui.status && !this.busy) ui.status = done;
    ui.paint();
  }

  // `onError` returns true for an error it has an answer to
  runBusy(kind, done, write, after, onError = null) {
    return this.track(this.busyWrite(kind, done, write, after, onError));
  }

  async busyWrite(kind, done, write, after, onError) {
    const { ui } = this;
    let answered = false;
    if (this.gitBusy) return;
    this.gitBusy = true;
    ui.status = '';
    ui.progressFrame = 0;
    this.setBusy(kind);
    ui.paint();
    try {
      await write(ui.top);
    } catch (error) {
      answered = onError !== null && onError(error);
      if (!answered) ui.status = error.message;
    } finally {
      this.clearBusy();
      this.gitBusy = false;
      this.queue.noteFree();
    }
    if (answered) return void ui.paint();
    this.finishBusy(done, after);
  }

  runWrite(name, args, kind, doneStatus, after, leave = null) {
    const { ui } = this;
    if (!ui.repo[name]) {
      ui.status = 'read only';
      return null;
    }
    const write = (top) => ui.repo[name](top, ...args);
    if (leave) leave();
    const refresh = () => after({ doneStatus });
    return this.runBusy(kind, doneStatus, write, refresh);
  }

  async apply(label, write, after) {
    const { ui } = this;
    try {
      await this.exclusive(write);
      ui.status = label;
      if (after) after();
      return true;
    } catch (error) {
      ui.status = error.message;
      return false;
    }
  }

  enqueueLazy(job) {
    this.queue.enqueue(job);
  }
}

module.exports = { OpsRunner };

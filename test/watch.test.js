/**
 * watch(): an agent waits for work instead of busy-polling.
 *
 * TDD: written before src/watch.js exists.
 *
 * Measured first, so the design is not guesswork:
 *   - fs.watch throws ENOENT on a directory that does not exist yet, and an
 *     agent's inbox usually does not exist before its first assignment;
 *   - a 50-task burst delivered 50/50 distinct events (nothing missed);
 *   - a watcher survives its directory being emptied.
 * Events are therefore a speed-up, and a poll remains the source of truth.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { watchInbox, waitForTask, pollInbox } from '../src/watch.js';
import { createTask, move, locate } from '../src/bus.js';
import { claim } from '../src/ownership.js';
import { STAGES, ROLES, REASONS } from '../src/paths.js';

function freshEnv() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'daines-watch-'));
  return { DAINES_HOME: home, _cleanup: () => fs.rmSync(home, { recursive: true, force: true }) };
}

const P = 'Proj';

function assign(env, taskId, agent) {
  createTask(P, { id: taskId, title: taskId }, env);
  move(P, taskId, { to: STAGES.PENDING, role: ROLES.LEAD, reason: REASONS.ASSIGNED, toAgent: agent }, env);
}

// --- pollInbox: the dependable floor ---

test('pollInbox lists tasks waiting for an agent', (t) => {
  const env = freshEnv(); t.after(env._cleanup);
  assign(env, 'p1', 'alice');
  assign(env, 'p2', 'alice');
  assign(env, 'p3', 'bob');

  const mine = pollInbox(P, 'alice', env);
  assert.deepEqual(mine.map((x) => x.taskId).sort(), ['p1', 'p2']);
});

test('pollInbox on an agent with no inbox yet returns empty, not an error', (t) => {
  const env = freshEnv(); t.after(env._cleanup);
  createTask(P, { id: 'x', title: 'x' }, env);
  assert.deepEqual(pollInbox(P, 'nobody', env), []);
});

// --- waitForTask: resolve as soon as work appears ---

test('waitForTask resolves immediately when a task is already waiting', async (t) => {
  const env = freshEnv(); t.after(env._cleanup);
  assign(env, 'w1', 'alice');

  const found = await waitForTask(P, 'alice', { timeoutMs: 2000 }, env);
  assert.equal(found.taskId, 'w1');
});

test('waitForTask resolves when a task arrives later', async (t) => {
  const env = freshEnv(); t.after(env._cleanup);
  createTask(P, { id: 'w2', title: 'w2' }, env);

  const pending = waitForTask(P, 'alice', { timeoutMs: 4000 }, env);
  setTimeout(() => {
    move(P, 'w2', { to: STAGES.PENDING, role: ROLES.LEAD, reason: REASONS.ASSIGNED, toAgent: 'alice' }, env);
  }, 150);

  const found = await pending;
  assert.equal(found.taskId, 'w2');
});

test('waitForTask works when the inbox directory does not exist yet', async (t) => {
  // fs.watch throws ENOENT on a missing dir; a brand new agent has no inbox.
  const env = freshEnv(); t.after(env._cleanup);
  createTask(P, { id: 'w3', title: 'w3' }, env);
  assert.equal(fs.existsSync(path.join(env.DAINES_HOME, P, 'pending', 'newbie')), false);

  const pending = waitForTask(P, 'newbie', { timeoutMs: 4000 }, env);
  setTimeout(() => {
    move(P, 'w3', { to: STAGES.PENDING, role: ROLES.LEAD, reason: REASONS.ASSIGNED, toAgent: 'newbie' }, env);
  }, 150);

  const found = await pending;
  assert.equal(found.taskId, 'w3');
});

test('waitForTask resolves null on timeout rather than hanging', async (t) => {
  const env = freshEnv(); t.after(env._cleanup);
  createTask(P, { id: 'w4', title: 'w4' }, env);
  const found = await waitForTask(P, 'alice', { timeoutMs: 250 }, env);
  assert.equal(found, null);
});

test('waitForTask can be aborted', async (t) => {
  const env = freshEnv(); t.after(env._cleanup);
  const controller = new AbortController();
  const pending = waitForTask(P, 'alice', { timeoutMs: 5000, signal: controller.signal }, env);
  setTimeout(() => controller.abort(), 100);
  const found = await pending;
  assert.equal(found, null);
});

test('waitForTask leaves no watcher or timer behind', async (t) => {
  const env = freshEnv(); t.after(env._cleanup);
  assign(env, 'w5', 'alice');
  await waitForTask(P, 'alice', { timeoutMs: 2000 }, env);
  // A leaked watcher or interval would keep the loop alive and hang the suite.
  assert.ok(true);
});

// --- watchInbox: a stream of arrivals ---

test('watchInbox calls back for each task that appears', async (t) => {
  const env = freshEnv(); t.after(env._cleanup);
  const seen = [];
  const stop = watchInbox(P, 'alice', (task) => seen.push(task.taskId), { intervalMs: 50 }, env);
  t.after(stop);

  assign(env, 'a1', 'alice');
  await new Promise((r) => setTimeout(r, 400));
  assign(env, 'a2', 'alice');
  await new Promise((r) => setTimeout(r, 400));

  assert.deepEqual(seen.sort(), ['a1', 'a2']);
});

test('watchInbox does not report the same task twice', async (t) => {
  const env = freshEnv(); t.after(env._cleanup);
  const seen = [];
  const stop = watchInbox(P, 'alice', (task) => seen.push(task.taskId), { intervalMs: 40 }, env);
  t.after(stop);

  assign(env, 'd1', 'alice');
  await new Promise((r) => setTimeout(r, 500));
  assert.deepEqual(seen, ['d1'], 'one arrival must produce exactly one callback');
});

test('watchInbox ignores tasks addressed to other agents', async (t) => {
  const env = freshEnv(); t.after(env._cleanup);
  const seen = [];
  const stop = watchInbox(P, 'alice', (task) => seen.push(task.taskId), { intervalMs: 40 }, env);
  t.after(stop);

  assign(env, 'o1', 'bob');
  await new Promise((r) => setTimeout(r, 350));
  assert.deepEqual(seen, []);
});

test('stopping a watch halts further callbacks', async (t) => {
  const env = freshEnv(); t.after(env._cleanup);
  const seen = [];
  const stop = watchInbox(P, 'alice', (task) => seen.push(task.taskId), { intervalMs: 40 }, env);

  assign(env, 's1', 'alice');
  await new Promise((r) => setTimeout(r, 300));
  stop();
  const countAtStop = seen.length;

  assign(env, 's2', 'alice');
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(seen.length, countAtStop, 'no callbacks after stop()');
});

test('a task claimed by another agent is not re-reported', async (t) => {
  const env = freshEnv(); t.after(env._cleanup);
  // A shared inbox: two agents watch, one claims.
  const seen = [];
  const stop = watchInbox(P, 'shared', (task) => seen.push(task.taskId), { intervalMs: 40 }, env);
  t.after(stop);

  assign(env, 'c1', 'shared');
  await new Promise((r) => setTimeout(r, 250));
  claim(P, 'c1', 'worker', env, { fromAgent: 'shared' });
  await new Promise((r) => setTimeout(r, 300));

  assert.equal(seen.filter((x) => x === 'c1').length, 1, 'claimed work must not resurface');
  assert.equal(locate(P, 'c1', env).stage, STAGES.PROGRESS);
});

test('a callback that throws does not kill the watcher', async (t) => {
  const env = freshEnv(); t.after(env._cleanup);
  const seen = [];
  const stop = watchInbox(P, 'alice', (task) => {
    seen.push(task.taskId);
    if (task.taskId === 'bad') throw new Error('handler blew up');
  }, { intervalMs: 40 }, env);
  t.after(stop);

  assign(env, 'bad', 'alice');
  await new Promise((r) => setTimeout(r, 300));
  assign(env, 'good', 'alice');
  await new Promise((r) => setTimeout(r, 400));

  assert.ok(seen.includes('good'), 'the watcher must survive a throwing handler');
});

test('watchInbox works without fs.watch events, on polling alone', async (t) => {
  const env = freshEnv(); t.after(env._cleanup);
  const seen = [];
  // useEvents:false proves the poll is a real floor, not decoration.
  const stop = watchInbox(P, 'alice', (task) => seen.push(task.taskId), { intervalMs: 50, useEvents: false }, env);
  t.after(stop);

  assign(env, 'poll-1', 'alice');
  await new Promise((r) => setTimeout(r, 400));
  assert.deepEqual(seen, ['poll-1']);
});

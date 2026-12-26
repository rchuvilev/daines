/**
 * Lead orchestration: splitting a task into subtasks and rolling results up.
 *
 * TDD: this file is written BEFORE src/orchestration.js exists. It must fail
 * with ERR_MODULE_NOT_FOUND first; every assertion below is a requirement,
 * not a description of code that already works.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  decompose, subtasksOf, parentOf, rollup, isBlocked, readySubtasks,
  blockingReasons, DependencyError,
} from '../src/orchestration.js';
import { createTask, move, locate, list, readEvents, inspect } from '../src/bus.js';
import { claim } from '../src/ownership.js';
import { openWork, addResult, closeWork, readContext } from '../src/context.js';
import { STAGES, ROLES, REASONS } from '../src/paths.js';

function freshEnv() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'daines-orch-'));
  return { DAINES_HOME: home, _cleanup: () => fs.rmSync(home, { recursive: true, force: true }) };
}

/**
 * Drive a task through the full legal lifecycle to archived/done.
 * There is deliberately no shortcut: in -> archived is not a legal move, so a
 * test that wants an accepted subtask must walk the same path a real agent does.
 */
function completeTask(env, project, taskId, { agent = 'alice', auditor = 'qa1' } = {}) {
  move(project, taskId, { to: STAGES.PENDING, role: ROLES.LEAD, reason: REASONS.ASSIGNED, toAgent: agent }, env);
  move(project, taskId, { to: STAGES.PROGRESS, role: ROLES.EXECUTOR, reason: REASONS.STARTED, toAgent: agent }, env);
  move(project, taskId, { to: STAGES.AUDITING, role: ROLES.EXECUTOR, reason: REASONS.SUBMITTED, toAgent: auditor }, env);
  move(project, taskId, { to: STAGES.OUT, role: ROLES.AUDITOR, reason: REASONS.PASSED }, env);
  move(project, taskId, { to: STAGES.ARCHIVED, role: ROLES.BOSS, reason: REASONS.ACCEPTED, notes: 'ok' }, env);
}

// --- decomposition ---

test('a Lead splits a parent task into subtasks that land in in/', (t) => {
  const env = freshEnv(); t.after(env._cleanup);
  const { taskId: parent } = createTask('P', { id: 'epic-1', title: 'Ship feature' }, env);

  const subs = decompose('P', parent, [
    { id: 'sub-a', title: 'Design' },
    { id: 'sub-b', title: 'Implement' },
  ], { by: 'lead1' }, env);

  assert.equal(subs.length, 2);
  for (const s of subs) {
    assert.equal(locate('P', s.taskId, env).stage, STAGES.IN);
    assert.equal(parentOf('P', s.taskId, env), 'epic-1');
  }
  assert.deepEqual(subtasksOf('P', 'epic-1', env).map((s) => s.taskId).sort(), ['sub-a', 'sub-b']);
});

test('decomposition records itself in the parent journal', (t) => {
  const env = freshEnv(); t.after(env._cleanup);
  createTask('P', { id: 'epic-2', title: 'Epic' }, env);
  decompose('P', 'epic-2', [{ id: 's1', title: 'One' }], { by: 'lead1' }, env);

  const ev = readEvents(locate('P', 'epic-2', env).dir).at(-1);
  assert.equal(ev.type, 'decomposed');
  assert.equal(ev.by, 'lead1');
  assert.deepEqual(ev.subtasks, ['s1']);
});

test('a subtask inherits the parent context so an executor is not starved', (t) => {
  const env = freshEnv(); t.after(env._cleanup);
  createTask('P', { id: 'epic-3', title: 'Epic', context: { 'brief.md': 'the whole picture' } }, env);
  const [sub] = decompose('P', 'epic-3', [{ id: 'sub-c', title: 'Part' }], { by: 'lead1', inheritContext: true }, env);

  const ctx = readContext(locate('P', sub.taskId, env).dir);
  assert.ok(ctx.original.includes('brief.md'), 'parent brief must reach the subtask');
});

test('only a Lead may decompose', (t) => {
  const env = freshEnv(); t.after(env._cleanup);
  createTask('P', { id: 'epic-4', title: 'Epic' }, env);
  assert.throws(
    () => decompose('P', 'epic-4', [{ id: 'x', title: 'X' }], { by: 'alice', role: ROLES.EXECUTOR }, env),
    /only a Lead may decompose|belongs to Lead/i,
  );
});

test('a subtask id must be unique across the project', (t) => {
  const env = freshEnv(); t.after(env._cleanup);
  createTask('P', { id: 'epic-5', title: 'Epic' }, env);
  decompose('P', 'epic-5', [{ id: 'dup', title: 'First' }], { by: 'lead1' }, env);
  assert.throws(
    () => decompose('P', 'epic-5', [{ id: 'dup', title: 'Second' }], { by: 'lead1' }, env),
    /already exists/,
  );
});

// --- dependencies ---

test('a subtask with unmet dependencies is blocked', (t) => {
  const env = freshEnv(); t.after(env._cleanup);
  createTask('P', { id: 'epic-6', title: 'Epic' }, env);
  decompose('P', 'epic-6', [
    { id: 'design', title: 'Design' },
    { id: 'build', title: 'Build', dependsOn: ['design'] },
  ], { by: 'lead1' }, env);

  assert.equal(isBlocked('P', 'build', env), true);
  assert.equal(isBlocked('P', 'design', env), false);
  assert.deepEqual(blockingReasons('P', 'build', env), ['design']);
});

test('ready subtasks exclude the blocked ones', (t) => {
  const env = freshEnv(); t.after(env._cleanup);
  createTask('P', { id: 'epic-7', title: 'Epic' }, env);
  decompose('P', 'epic-7', [
    { id: 'a', title: 'A' },
    { id: 'b', title: 'B', dependsOn: ['a'] },
    { id: 'c', title: 'C' },
  ], { by: 'lead1' }, env);

  assert.deepEqual(readySubtasks('P', 'epic-7', env).map((s) => s.taskId).sort(), ['a', 'c']);
});

test('a dependency is satisfied once its subtask is archived done', (t) => {
  const env = freshEnv(); t.after(env._cleanup);
  createTask('P', { id: 'epic-8', title: 'Epic' }, env);
  decompose('P', 'epic-8', [
    { id: 'first', title: 'First' },
    { id: 'second', title: 'Second', dependsOn: ['first'] },
  ], { by: 'lead1' }, env);

  move('P', 'first', { to: STAGES.PENDING, role: ROLES.LEAD, reason: REASONS.ASSIGNED, toAgent: 'alice' }, env);
  move('P', 'first', { to: STAGES.PROGRESS, role: ROLES.EXECUTOR, reason: REASONS.STARTED, toAgent: 'alice' }, env);
  move('P', 'first', { to: STAGES.AUDITING, role: ROLES.EXECUTOR, reason: REASONS.SUBMITTED, toAgent: 'qa1' }, env);
  move('P', 'first', { to: STAGES.OUT, role: ROLES.AUDITOR, reason: REASONS.PASSED }, env);
  assert.equal(isBlocked('P', 'second', env), true, 'still blocked while the dependency awaits the Boss');

  move('P', 'first', { to: STAGES.ARCHIVED, role: ROLES.BOSS, reason: REASONS.ACCEPTED, notes: 'ok' }, env);
  assert.equal(isBlocked('P', 'second', env), false, 'accepted work unblocks the dependent subtask');
});

test('a canceled dependency does NOT count as satisfied', (t) => {
  const env = freshEnv(); t.after(env._cleanup);
  createTask('P', { id: 'epic-9', title: 'Epic' }, env);
  decompose('P', 'epic-9', [
    { id: 'dead', title: 'Dead' },
    { id: 'needs', title: 'Needs', dependsOn: ['dead'] },
  ], { by: 'lead1' }, env);

  move('P', 'dead', { to: STAGES.ARCHIVED, role: ROLES.LEAD, reason: REASONS.CANCELED, notes: 'dropped' }, env);
  assert.equal(isBlocked('P', 'needs', env), true, 'a canceled dependency must not satisfy anything');
});

test('a dependency on an unknown subtask is refused at decomposition time', (t) => {
  const env = freshEnv(); t.after(env._cleanup);
  createTask('P', { id: 'epic-10', title: 'Epic' }, env);
  assert.throws(
    () => decompose('P', 'epic-10', [{ id: 'x', title: 'X', dependsOn: ['ghost'] }], { by: 'lead1' }, env),
    DependencyError,
  );
});

test('a dependency cycle is refused', (t) => {
  const env = freshEnv(); t.after(env._cleanup);
  createTask('P', { id: 'epic-11', title: 'Epic' }, env);
  assert.throws(
    () => decompose('P', 'epic-11', [
      { id: 'p', title: 'P', dependsOn: ['q'] },
      { id: 'q', title: 'Q', dependsOn: ['p'] },
    ], { by: 'lead1' }, env),
    /cycle/i,
  );
});

test('a subtask cannot depend on itself', (t) => {
  const env = freshEnv(); t.after(env._cleanup);
  createTask('P', { id: 'epic-12', title: 'Epic' }, env);
  assert.throws(
    () => decompose('P', 'epic-12', [{ id: 'self', title: 'Self', dependsOn: ['self'] }], { by: 'lead1' }, env),
    /cycle|itself/i,
  );
});

// --- rollup ---

test('rollup reports progress across subtasks', (t) => {
  const env = freshEnv(); t.after(env._cleanup);
  createTask('P', { id: 'epic-13', title: 'Epic' }, env);
  decompose('P', 'epic-13', [
    { id: 'r1', title: 'R1' }, { id: 'r2', title: 'R2' },
  ], { by: 'lead1' }, env);

  let state = rollup('P', 'epic-13', env);
  assert.equal(state.total, 2);
  assert.equal(state.done, 0);
  assert.equal(state.complete, false);

  completeTask(env, 'P', 'r1');
  state = rollup('P', 'epic-13', env);
  assert.equal(state.done, 1);
  assert.equal(state.complete, false);

  completeTask(env, 'P', 'r2');
  state = rollup('P', 'epic-13', env);
  assert.equal(state.done, 2);
  assert.equal(state.complete, true, 'a parent is complete when every subtask is accepted');
});

test('rollup counts a canceled subtask as resolved but not done', (t) => {
  const env = freshEnv(); t.after(env._cleanup);
  createTask('P', { id: 'epic-14', title: 'Epic' }, env);
  decompose('P', 'epic-14', [{ id: 'k1', title: 'K1' }, { id: 'k2', title: 'K2' }], { by: 'lead1' }, env);

  completeTask(env, 'P', 'k1');
  move('P', 'k2', { to: STAGES.ARCHIVED, role: ROLES.LEAD, reason: REASONS.CANCELED, notes: 'not needed' }, env);

  const state = rollup('P', 'epic-14', env);
  assert.equal(state.done, 1);
  assert.equal(state.canceled, 1);
  assert.equal(state.outstanding, 0);
  assert.equal(state.complete, true, 'nothing is left outstanding');
});

test('rollup gathers the subtask results into the parent context', (t) => {
  const env = freshEnv(); t.after(env._cleanup);
  createTask('P', { id: 'epic-15', title: 'Epic' }, env);
  decompose('P', 'epic-15', [{ id: 'g1', title: 'G1' }], { by: 'lead1' }, env);

  move('P', 'g1', { to: STAGES.PENDING, role: ROLES.LEAD, reason: REASONS.ASSIGNED, toAgent: 'alice' }, env);
  const handle = claim('P', 'g1', 'alice', env);
  const w = openWork(handle.dir, { role: ROLES.EXECUTOR, agentId: 'alice', project: 'P', taskId: 'g1', env, summary: 'did g1' });
  addResult(w.dir, 'g1-result.txt', 'the answer');
  closeWork(w.dir);
  move('P', 'g1', { to: STAGES.AUDITING, role: ROLES.EXECUTOR, reason: REASONS.SUBMITTED, toAgent: 'qa1' }, env);
  move('P', 'g1', { to: STAGES.OUT, role: ROLES.AUDITOR, reason: REASONS.PASSED }, env);
  move('P', 'g1', { to: STAGES.ARCHIVED, role: ROLES.BOSS, reason: REASONS.ACCEPTED, notes: 'ok' }, env);

  const state = rollup('P', 'epic-15', env, { gather: true });
  assert.equal(state.complete, true);

  const parentCtx = readContext(locate('P', 'epic-15', env).dir);
  const names = parentCtx.contributions.map((c) => c.name).join(' ');
  assert.match(names, /g1/, 'the subtask result must be folded into the parent');
});

test('rollup on a task with no subtasks is explicit, not a silent zero', (t) => {
  const env = freshEnv(); t.after(env._cleanup);
  createTask('P', { id: 'lonely', title: 'Lonely' }, env);
  const state = rollup('P', 'lonely', env);
  assert.equal(state.total, 0);
  assert.equal(state.hasSubtasks, false);
  assert.equal(state.complete, false, 'a leaf task is not "complete" just because it has no children');
});

// --- exclusivity still holds for subtasks ---

test('subtasks obey the same single-owner rule as any task', (t) => {
  const env = freshEnv(); t.after(env._cleanup);
  createTask('P', { id: 'epic-16', title: 'Epic' }, env);
  decompose('P', 'epic-16', [{ id: 'x1', title: 'X1' }], { by: 'lead1' }, env);
  move('P', 'x1', { to: STAGES.PENDING, role: ROLES.LEAD, reason: REASONS.ASSIGNED, toAgent: 'alice' }, env);

  claim('P', 'x1', 'alice', env);
  assert.throws(() => claim('P', 'x1', 'bob', env), /not available/i);
});

test('a parent cannot be archived while a subtask is outstanding', (t) => {
  const env = freshEnv(); t.after(env._cleanup);
  createTask('P', { id: 'epic-17', title: 'Epic' }, env);
  decompose('P', 'epic-17', [{ id: 'o1', title: 'O1' }], { by: 'lead1' }, env);

  const state = rollup('P', 'epic-17', env);
  assert.equal(state.outstanding, 1);
  assert.equal(state.complete, false);
});

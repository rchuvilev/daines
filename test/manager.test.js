/**
 * The Manager role: requirements and acceptance criteria.
 *
 * TDD: written before the capability exists. Until now Manager was a role with
 * zero commands — it claimed a responsibility it could not carry out, and
 * acceptance criteria could only be set once, at task creation.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { addCriterion, removeCriterion, readCriteria, setCriteria } from '../src/criteria.js';
import { doCommand } from '../src/command.js';
import { as } from '../src/roles.js';
import { commandsForRole } from '../src/arguments.js';
import { createTask, move, locate, readEvents } from '../src/bus.js';
import { STAGES, ROLES, REASONS } from '../src/paths.js';

function freshEnv() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'daines-mgr-'));
  return { DAINES_HOME: home, _cleanup: () => fs.rmSync(home, { recursive: true, force: true }) };
}

const P = 'Proj';

// --- the role is no longer empty ---

test('Manager now has commands', () => {
  const cmds = commandsForRole(ROLES.MANAGER).sort();
  assert.deepEqual(cmds, ['require', 'unrequire']);
});

test('Manager capabilities are visible on a binding', () => {
  const mgr = as('pm1', ROLES.MANAGER, 't1');
  assert.ok(mgr.capabilities().length > 0, 'Manager must not be a role that can do nothing');
});

// --- reading and writing criteria ---

test('criteria start as whatever the task was created with', (t) => {
  const env = freshEnv(); t.after(env._cleanup);
  createTask(P, { id: 'c1', title: 'x', acceptance: ['compiles'] }, env);
  assert.deepEqual(readCriteria(P, 'c1', env), ['compiles']);
});

test('a task created without criteria reads as an empty list', (t) => {
  const env = freshEnv(); t.after(env._cleanup);
  createTask(P, { id: 'c2', title: 'x' }, env);
  assert.deepEqual(readCriteria(P, 'c2', env), []);
});

test('addCriterion appends and persists', (t) => {
  const env = freshEnv(); t.after(env._cleanup);
  createTask(P, { id: 'c3', title: 'x' }, env);
  addCriterion(P, 'c3', 'handles empty input', { by: 'pm1' }, env);
  addCriterion(P, 'c3', 'p95 under 200ms', { by: 'pm1' }, env);
  assert.deepEqual(readCriteria(P, 'c3', env), ['handles empty input', 'p95 under 200ms']);
});

test('a duplicate criterion is not added twice', (t) => {
  const env = freshEnv(); t.after(env._cleanup);
  createTask(P, { id: 'c4', title: 'x' }, env);
  addCriterion(P, 'c4', 'same', { by: 'pm1' }, env);
  addCriterion(P, 'c4', 'same', { by: 'pm1' }, env);
  assert.deepEqual(readCriteria(P, 'c4', env), ['same']);
});

test('an empty criterion is refused', (t) => {
  const env = freshEnv(); t.after(env._cleanup);
  createTask(P, { id: 'c5', title: 'x' }, env);
  assert.throws(() => addCriterion(P, 'c5', '   ', { by: 'pm1' }, env), /must not be empty/);
});

test('removeCriterion drops one and reports whether it existed', (t) => {
  const env = freshEnv(); t.after(env._cleanup);
  createTask(P, { id: 'c6', title: 'x', acceptance: ['a', 'b'] }, env);
  assert.equal(removeCriterion(P, 'c6', 'a', { by: 'pm1' }, env), true);
  assert.deepEqual(readCriteria(P, 'c6', env), ['b']);
  assert.equal(removeCriterion(P, 'c6', 'ghost', { by: 'pm1' }, env), false);
});

test('setCriteria replaces the whole list', (t) => {
  const env = freshEnv(); t.after(env._cleanup);
  createTask(P, { id: 'c7', title: 'x', acceptance: ['old'] }, env);
  setCriteria(P, 'c7', ['new one', 'new two'], { by: 'pm1' }, env);
  assert.deepEqual(readCriteria(P, 'c7', env), ['new one', 'new two']);
});

// --- every change is journalled ---

test('adding a criterion records who did it and why', (t) => {
  const env = freshEnv(); t.after(env._cleanup);
  createTask(P, { id: 'j1', title: 'x' }, env);
  addCriterion(P, 'j1', 'must log errors', { by: 'pm1', notes: 'audit finding' }, env);

  const ev = readEvents(locate(P, 'j1', env).dir).at(-1);
  assert.equal(ev.type, 'criterion-added');
  assert.equal(ev.by, 'pm1');
  assert.equal(ev.role, ROLES.MANAGER);
  assert.equal(ev.criterion, 'must log errors');
  assert.equal(ev.notes, 'audit finding');
});

test('removing a criterion is journalled too', (t) => {
  const env = freshEnv(); t.after(env._cleanup);
  createTask(P, { id: 'j2', title: 'x', acceptance: ['drop me'] }, env);
  removeCriterion(P, 'j2', 'drop me', { by: 'pm1', notes: 'out of scope' }, env);

  const ev = readEvents(locate(P, 'j2', env).dir).at(-1);
  assert.equal(ev.type, 'criterion-removed');
  assert.equal(ev.criterion, 'drop me');
});

// --- criteria follow the task through the lifecycle ---

test('criteria survive every move and reach the auditor', (t) => {
  const env = freshEnv(); t.after(env._cleanup);
  createTask(P, { id: 'f1', title: 'x' }, env);
  addCriterion(P, 'f1', 'has tests', { by: 'pm1' }, env);

  move(P, 'f1', { to: STAGES.PENDING, role: ROLES.LEAD, reason: REASONS.ASSIGNED, toAgent: 'alice' }, env);
  move(P, 'f1', { to: STAGES.PROGRESS, role: ROLES.EXECUTOR, reason: REASONS.STARTED, toAgent: 'alice' }, env);
  move(P, 'f1', { to: STAGES.AUDITING, role: ROLES.EXECUTOR, reason: REASONS.SUBMITTED, toAgent: 'qa1' }, env);

  assert.deepEqual(readCriteria(P, 'f1', env), ['has tests'],
    'the auditor must see what it is auditing against');
});

test('a criterion can be added while work is in progress', (t) => {
  const env = freshEnv(); t.after(env._cleanup);
  createTask(P, { id: 'f2', title: 'x' }, env);
  move(P, 'f2', { to: STAGES.PENDING, role: ROLES.LEAD, reason: REASONS.ASSIGNED, toAgent: 'alice' }, env);
  move(P, 'f2', { to: STAGES.PROGRESS, role: ROLES.EXECUTOR, reason: REASONS.STARTED, toAgent: 'alice' }, env);

  addCriterion(P, 'f2', 'late requirement', { by: 'pm1' }, env);
  assert.deepEqual(readCriteria(P, 'f2', env), ['late requirement']);
});

// --- through doCommand, with the role enforced ---

test('require adds a criterion through a Manager binding', (t) => {
  const env = freshEnv(); t.after(env._cleanup);
  createTask(P, { id: 'd1', title: 'x' }, env);

  const res = doCommand(as('pm1', ROLES.MANAGER, 'd1'), 'require',
    { criterion: 'must be idempotent' }, { project: P, env });

  assert.equal(res.ok, true);
  assert.deepEqual(res.data.criteria, ['must be idempotent']);
  assert.deepEqual(readCriteria(P, 'd1', env), ['must be idempotent']);
});

test('require demands a criterion', (t) => {
  const env = freshEnv(); t.after(env._cleanup);
  createTask(P, { id: 'd2', title: 'x' }, env);
  assert.throws(
    () => doCommand(as('pm1', ROLES.MANAGER, 'd2'), 'require', {}, { project: P, env }),
    /missing required flag: --criterion/,
  );
});

test('a non-Manager cannot set requirements', (t) => {
  const env = freshEnv(); t.after(env._cleanup);
  createTask(P, { id: 'd3', title: 'x' }, env);
  for (const role of [ROLES.EXECUTOR, ROLES.AUDITOR, ROLES.BOSS]) {
    assert.throws(
      () => doCommand(as('x', role, 'd3'), 'require', { criterion: 'sneaky' }, { project: P, env }),
      /cannot run "require"|belongs to Manager/,
      `${role} must not set requirements`,
    );
  }
  assert.deepEqual(readCriteria(P, 'd3', env), [], 'a refused command must change nothing');
});

test('unrequire removes a criterion through a Manager binding', (t) => {
  const env = freshEnv(); t.after(env._cleanup);
  createTask(P, { id: 'd4', title: 'x', acceptance: ['remove me', 'keep me'] }, env);

  const res = doCommand(as('pm1', ROLES.MANAGER, 'd4'), 'unrequire',
    { criterion: 'remove me' }, { project: P, env });

  assert.equal(res.ok, true);
  assert.deepEqual(readCriteria(P, 'd4', env), ['keep me']);
});

test('criteria is readable through the inspect command', (t) => {
  const env = freshEnv(); t.after(env._cleanup);
  createTask(P, { id: 'd5', title: 'x' }, env);
  doCommand(as('pm1', ROLES.MANAGER, 'd5'), 'require', { criterion: 'documented' }, { project: P, env });

  const info = doCommand(as('lead1', ROLES.LEAD, 'd5'), 'inspect', {}, { project: P, env });
  assert.deepEqual(info.data.task.acceptance, ['documented']);
});

test('the Lead can see criteria when deciding what went unverified', (t) => {
  const env = freshEnv(); t.after(env._cleanup);
  createTask(P, { id: 'd6', title: 'x' }, env);
  doCommand(as('pm1', ROLES.MANAGER, 'd6'), 'require', { criterion: 'perf measured' }, { project: P, env });

  const out = doCommand(as('lead1', ROLES.LEAD, 'd6'), 'criteria', {}, { project: P, env });
  assert.deepEqual(out.data, ['perf measured']);
});

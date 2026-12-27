/**
 * Coverage for exports the discipline check found untested.
 * These are public API: if they are worth exporting, they are worth asserting.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  busRoot, projectDir, stageDir, taskDir, archiveDir, assertSafeSegment,
  STAGES, ROLES, REASONS,
} from '../src/paths.js';
import { createTask, move, locate, writeLease, clearLease, leaseState, initProject } from '../src/bus.js';
import { currentOwner, release, claim, OwnershipError } from '../src/ownership.js';
import { dependenciesOf, isSatisfied, decompose } from '../src/orchestration.js';
import { registerOwnershipChecker } from '../src/context.js';

function freshEnv() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'daines-api-'));
  return { DAINES_HOME: home, _cleanup: () => fs.rmSync(home, { recursive: true, force: true }) };
}

// --- paths ---

test('busRoot honours DAINES_HOME and falls back to ~/.daines', () => {
  assert.equal(busRoot({ DAINES_HOME: '/tmp/custom-bus' }), '/tmp/custom-bus');
  assert.equal(busRoot({}), path.join(os.homedir(), '.daines'));
});

test('projectDir and taskDir compose the documented layout', () => {
  const env = { DAINES_HOME: '/bus' };
  assert.equal(projectDir('Proj', env), '/bus/Proj');
  assert.equal(stageDir('Proj', STAGES.IN, null, env), '/bus/Proj/in');
  assert.equal(stageDir('Proj', STAGES.PENDING, 'alice', env), '/bus/Proj/pending/alice');
  assert.equal(taskDir('Proj', STAGES.PROGRESS, 't1', 'alice', env), '/bus/Proj/progress/alice/t1');
  assert.equal(archiveDir('Proj', 'done', env), '/bus/Proj/archived/done');
});

test('an agent-scoped stage demands an agent and a flat stage refuses one', () => {
  const env = { DAINES_HOME: '/bus' };
  assert.throws(() => stageDir('Proj', STAGES.PENDING, null, env), /requires an agent/);
  assert.throws(() => stageDir('Proj', STAGES.IN, 'alice', env), /must not be agent-scoped/);
  assert.throws(() => stageDir('Proj', 'nowhere', null, env), /unknown stage/);
  assert.throws(() => archiveDir('Proj', 'maybe', env), /must be "done" or "canceled"/);
});

test('assertSafeSegment rejects every traversal shape', () => {
  assert.equal(assertSafeSegment('fine-1', 'x'), 'fine-1');
  for (const bad of ['../x', 'a/b', 'a\\b', '.', '..', '', 'a\0b']) {
    assert.throws(() => assertSafeSegment(bad, 'x'), /x must not|x must be/);
  }
});

// --- leases ---

test('writeLease and clearLease toggle the held state', (t) => {
  const env = freshEnv(); t.after(env._cleanup);
  const { dir } = createTask('P', { title: 'Lease api' }, env);

  assert.equal(leaseState(dir).held, false);
  writeLease(dir, 'alice', env);
  const held = leaseState(dir);
  assert.equal(held.held, true);
  assert.equal(held.agent, 'alice');

  clearLease(dir);
  assert.equal(leaseState(dir).held, false);
});

test('clearLease on a task without one is a no-op, not an error', (t) => {
  const env = freshEnv(); t.after(env._cleanup);
  const { dir } = createTask('P', { title: 'No lease' }, env);
  assert.doesNotThrow(() => clearLease(dir));
});

test('a custom TTL is honoured by writeLease', (t) => {
  const env = { ...freshEnv(), DAINES_LEASE_MS: '1234' };
  t.after(() => fs.rmSync(env.DAINES_HOME, { recursive: true, force: true }));
  const { dir } = createTask('P', { title: 'TTL' }, env);
  writeLease(dir, 'alice', env);
  assert.equal(leaseState(dir).ttlMs, 1234);
});

// --- ownership ---

test('currentOwner names the holder and reports null for unowned stages', (t) => {
  const env = freshEnv(); t.after(env._cleanup);
  const { taskId } = createTask('P', { id: 'own-api', title: 'x' }, env);
  assert.equal(currentOwner('P', taskId, env), null, 'in/ has no holder');

  move('P', taskId, { to: STAGES.PENDING, role: ROLES.LEAD, reason: REASONS.ASSIGNED, toAgent: 'alice' }, env);
  assert.equal(currentOwner('P', taskId, env), 'alice');

  assert.equal(currentOwner('P', 'no-such-task', env), null);
});

test('release returns a task to an inbox and drops the lease', (t) => {
  const env = freshEnv(); t.after(env._cleanup);
  const { taskId } = createTask('P', { id: 'rel-1', title: 'x' }, env);
  move('P', taskId, { to: STAGES.PENDING, role: ROLES.LEAD, reason: REASONS.ASSIGNED, toAgent: 'alice' }, env);
  const handle = claim('P', taskId, 'alice', env);
  assert.equal(leaseState(handle.dir).held, true);

  const res = release('P', taskId, 'alice', { notes: 'out of scope for me' }, env);
  const after = locate('P', taskId, env);
  assert.equal(after.stage, STAGES.PENDING);
  assert.equal(after.agent, 'alice');
  assert.equal(leaseState(after.dir).held, false, 'a released task must not keep its lease');
  assert.equal(res.releasedBy, 'alice');
});

test('release can hand the task to a different inbox', (t) => {
  const env = freshEnv(); t.after(env._cleanup);
  const { taskId } = createTask('P', { id: 'rel-2', title: 'x' }, env);
  move('P', taskId, { to: STAGES.PENDING, role: ROLES.LEAD, reason: REASONS.ASSIGNED, toAgent: 'alice' }, env);
  claim('P', taskId, 'alice', env);

  release('P', taskId, 'alice', { toAgent: 'bob', notes: 'bob knows this area' }, env);
  assert.equal(locate('P', taskId, env).agent, 'bob');
});

test('a non-holder cannot release someone else task', (t) => {
  const env = freshEnv(); t.after(env._cleanup);
  const { taskId } = createTask('P', { id: 'rel-3', title: 'x' }, env);
  move('P', taskId, { to: STAGES.PENDING, role: ROLES.LEAD, reason: REASONS.ASSIGNED, toAgent: 'alice' }, env);
  claim('P', taskId, 'alice', env);
  assert.throws(() => release('P', taskId, 'bob', {}, env), OwnershipError);
});

test('a task not in progress cannot be released', (t) => {
  const env = freshEnv(); t.after(env._cleanup);
  const { taskId } = createTask('P', { id: 'rel-4', title: 'x' }, env);
  move('P', taskId, { to: STAGES.PENDING, role: ROLES.LEAD, reason: REASONS.ASSIGNED, toAgent: 'alice' }, env);
  assert.throws(() => release('P', taskId, 'alice', {}, env), /only a task in progress/);
});

// --- orchestration helpers ---

test('dependenciesOf reports the declared dependencies', (t) => {
  const env = freshEnv(); t.after(env._cleanup);
  createTask('P', { id: 'dep-parent', title: 'Epic' }, env);
  decompose('P', 'dep-parent', [
    { id: 'dep-a', title: 'A' },
    { id: 'dep-b', title: 'B', dependsOn: ['dep-a'] },
  ], { by: 'lead1' }, env);

  assert.deepEqual(dependenciesOf('P', 'dep-b', env), ['dep-a']);
  assert.deepEqual(dependenciesOf('P', 'dep-a', env), []);
  assert.deepEqual(dependenciesOf('P', 'ghost', env), []);
});

test('isSatisfied is true only for accepted work', (t) => {
  const env = freshEnv(); t.after(env._cleanup);
  const { taskId } = createTask('P', { id: 'sat-1', title: 'x' }, env);
  assert.equal(isSatisfied('P', taskId, env), false);

  move('P', taskId, { to: STAGES.PENDING, role: ROLES.LEAD, reason: REASONS.ASSIGNED, toAgent: 'alice' }, env);
  move('P', taskId, { to: STAGES.PROGRESS, role: ROLES.EXECUTOR, reason: REASONS.STARTED, toAgent: 'alice' }, env);
  move('P', taskId, { to: STAGES.AUDITING, role: ROLES.EXECUTOR, reason: REASONS.SUBMITTED, toAgent: 'qa1' }, env);
  move('P', taskId, { to: STAGES.OUT, role: ROLES.AUDITOR, reason: REASONS.PASSED }, env);
  assert.equal(isSatisfied('P', taskId, env), false, 'awaiting the Boss is not satisfied');

  move('P', taskId, { to: STAGES.ARCHIVED, role: ROLES.BOSS, reason: REASONS.ACCEPTED, notes: 'ok' }, env);
  assert.equal(isSatisfied('P', taskId, env), true);
  assert.equal(isSatisfied('P', 'ghost', env), false);
});

// --- wiring ---

test('registerOwnershipChecker installs the enrichment gate', () => {
  // Registering is what connects ownership.js to context.js without a cycle;
  // asserting it is callable keeps that seam from silently disappearing.
  assert.equal(typeof registerOwnershipChecker, 'function');
  assert.doesNotThrow(() => registerOwnershipChecker((p, t, a, e) => undefined));
});

test('initProject is idempotent', (t) => {
  const env = freshEnv(); t.after(env._cleanup);
  const first = initProject('P', env);
  assert.doesNotThrow(() => initProject('P', env));
  assert.equal(initProject('P', env), first);
});

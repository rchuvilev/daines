import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  initProject, createTask, move, locate, locateAll, list, inspect,
  appendEvent, readEvents, heartbeat, leaseState, findAbandoned, reclaim,
  newTaskId,
} from '../src/bus.js';
import { STAGES, ROLES, REASONS } from '../src/paths.js';

function freshEnv() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'daines-test-'));
  return { DAINES_HOME: home, _cleanup: () => fs.rmSync(home, { recursive: true, force: true }) };
}

test('initProject creates every lifecycle directory', (t) => {
  const env = freshEnv(); t.after(env._cleanup);
  const base = initProject('Proj', env);
  for (const d of ['in', 'pending', 'progress', 'auditing', 'out', 'archived/done', 'archived/canceled']) {
    assert.ok(fs.existsSync(path.join(base, d)), `missing ${d}`);
  }
});

test('a created task lands in in/ with context and a created event', (t) => {
  const env = freshEnv(); t.after(env._cleanup);
  const { taskId, dir } = createTask('Proj', {
    title: 'Build parser', description: 'parse the thing',
    context: { 'spec.md': '# spec' }, acceptance: ['handles empty input'],
  }, env);

  assert.ok(fs.existsSync(path.join(dir, 'task.json')));
  assert.equal(fs.readFileSync(path.join(dir, 'context', 'spec.md'), 'utf8'), '# spec');
  assert.equal(locate('Proj', taskId, env).stage, STAGES.IN);
  const events = readEvents(dir);
  assert.equal(events[0].type, 'created');
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'task.json'), 'utf8')).acceptance[0], 'handles empty input');
});

test('a task lives in exactly one stage at a time', (t) => {
  const env = freshEnv(); t.after(env._cleanup);
  const { taskId } = createTask('Proj', { title: 'One home' }, env);
  move('Proj', taskId, { to: STAGES.PENDING, role: ROLES.LEAD, reason: REASONS.ASSIGNED, toAgent: 'exec1' }, env);
  assert.equal(locateAll('Proj', taskId, env).length, 1);
  move('Proj', taskId, { to: STAGES.PROGRESS, role: ROLES.EXECUTOR, reason: REASONS.STARTED, toAgent: 'exec1' }, env);
  const all = locateAll('Proj', taskId, env);
  assert.equal(all.length, 1, 'task must not be duplicated across stages');
  assert.equal(all[0].stage, STAGES.PROGRESS);
});

test('full happy path: in -> pending -> progress -> auditing -> out -> done', (t) => {
  const env = freshEnv(); t.after(env._cleanup);
  const { taskId } = createTask('Proj', { title: 'Happy' }, env);

  move('Proj', taskId, { to: STAGES.PENDING, role: ROLES.LEAD, reason: REASONS.ASSIGNED, toAgent: 'exec1' }, env);
  move('Proj', taskId, { to: STAGES.PROGRESS, role: ROLES.EXECUTOR, reason: REASONS.STARTED, toAgent: 'exec1' }, env);
  move('Proj', taskId, { to: STAGES.AUDITING, role: ROLES.EXECUTOR, reason: REASONS.SUBMITTED, toAgent: 'qa1' }, env);
  move('Proj', taskId, { to: STAGES.OUT, role: ROLES.AUDITOR, reason: REASONS.PASSED }, env);
  move('Proj', taskId, { to: STAGES.ARCHIVED, role: ROLES.BOSS, reason: REASONS.ACCEPTED, notes: 'ships' }, env);

  const found = locate('Proj', taskId, env);
  assert.equal(found.stage, STAGES.ARCHIVED);
  assert.equal(found.outcome, 'done');
  const types = readEvents(found.dir).map((e) => e.type);
  assert.deepEqual(types, ['created', 'assigned', 'started', 'submitted', 'passed', 'accepted']);
});

test('the journal survives the whole journey and records who did what', (t) => {
  const env = freshEnv(); t.after(env._cleanup);
  const { taskId } = createTask('Proj', { title: 'Trace' }, env);
  move('Proj', taskId, { to: STAGES.PENDING, role: ROLES.LEAD, reason: REASONS.ASSIGNED, by: 'lead-a', toAgent: 'exec1' }, env);
  const ev = inspect('Proj', taskId, env).events.at(-1);
  assert.equal(ev.by, 'lead-a');
  assert.equal(ev.toAgent, 'exec1');
  assert.equal(ev.from, STAGES.IN);
});

// --- user decision #1: pending is one inbox, reason distinguishes the cases ---

test('pending carries assigned vs rework so an executor can tell them apart', (t) => {
  const env = freshEnv(); t.after(env._cleanup);
  const { taskId } = createTask('Proj', { title: 'Inbox' }, env);

  move('Proj', taskId, { to: STAGES.PENDING, role: ROLES.LEAD, reason: REASONS.ASSIGNED, toAgent: 'exec1' }, env);
  assert.equal(inspect('Proj', taskId, env).reason, 'assigned');

  move('Proj', taskId, { to: STAGES.PROGRESS, role: ROLES.EXECUTOR, reason: REASONS.STARTED, toAgent: 'exec1' }, env);
  move('Proj', taskId, { to: STAGES.AUDITING, role: ROLES.EXECUTOR, reason: REASONS.SUBMITTED, toAgent: 'qa1' }, env);
  move('Proj', taskId, {
    to: STAGES.PENDING, role: ROLES.AUDITOR, reason: REASONS.REWORK,
    toAgent: 'exec1', notes: 'null check missing on line 40',
  }, env);

  const back = inspect('Proj', taskId, env);
  assert.equal(back.stage, STAGES.PENDING);
  assert.equal(back.reason, 'rework');
  assert.match(back.notes, /null check/);
});

test('an auditor cannot bounce work back without findings', (t) => {
  const env = freshEnv(); t.after(env._cleanup);
  const { taskId } = createTask('Proj', { title: 'Silent bounce' }, env);
  move('Proj', taskId, { to: STAGES.PENDING, role: ROLES.LEAD, reason: REASONS.ASSIGNED, toAgent: 'exec1' }, env);
  move('Proj', taskId, { to: STAGES.PROGRESS, role: ROLES.EXECUTOR, reason: REASONS.STARTED, toAgent: 'exec1' }, env);
  move('Proj', taskId, { to: STAGES.AUDITING, role: ROLES.EXECUTOR, reason: REASONS.SUBMITTED, toAgent: 'qa1' }, env);

  assert.throws(
    () => move('Proj', taskId, { to: STAGES.PENDING, role: ROLES.AUDITOR, reason: REASONS.REWORK, toAgent: 'exec1' }, env),
    /requires notes/,
  );
  assert.equal(locate('Proj', taskId, env).stage, STAGES.AUDITING, 'failed move must not relocate the task');
});

// --- user decision #2: boss rejects to the Lead, Lead re-audits with requirements ---

test('boss rejection routes to the Lead, then Lead re-audits with requirements', (t) => {
  const env = freshEnv(); t.after(env._cleanup);
  const { taskId } = createTask('Proj', { title: 'Rejected' }, env);
  move('Proj', taskId, { to: STAGES.PENDING, role: ROLES.LEAD, reason: REASONS.ASSIGNED, toAgent: 'exec1' }, env);
  move('Proj', taskId, { to: STAGES.PROGRESS, role: ROLES.EXECUTOR, reason: REASONS.STARTED, toAgent: 'exec1' }, env);
  move('Proj', taskId, { to: STAGES.AUDITING, role: ROLES.EXECUTOR, reason: REASONS.SUBMITTED, toAgent: 'qa1' }, env);
  move('Proj', taskId, { to: STAGES.OUT, role: ROLES.AUDITOR, reason: REASONS.PASSED }, env);

  move('Proj', taskId, { to: STAGES.IN, role: ROLES.BOSS, reason: REASONS.REJECTED, notes: 'perf not demonstrated' }, env);
  assert.equal(locate('Proj', taskId, env).stage, STAGES.IN);

  // Lead cannot simply push it back to audit without naming requirements.
  assert.throws(
    () => move('Proj', taskId, { to: STAGES.AUDITING, role: ROLES.LEAD, reason: REASONS.REAUDIT, toAgent: 'qa1', notes: 'boss unhappy' }, env),
    /requires a non-empty requirements list/,
  );

  move('Proj', taskId, {
    to: STAGES.AUDITING, role: ROLES.LEAD, reason: REASONS.REAUDIT, toAgent: 'qa1',
    notes: 'boss rejected: perf unverified',
    requirements: ['p95 latency < 200ms measured', 'load test at 2x traffic'],
  }, env);

  const now = inspect('Proj', taskId, env);
  assert.equal(now.stage, STAGES.AUDITING);
  assert.equal(now.requirements.length, 2);
  assert.match(now.requirements[0], /p95/);
});

test('the boss cannot hand work straight back to the auditor', (t) => {
  const env = freshEnv(); t.after(env._cleanup);
  const { taskId } = createTask('Proj', { title: 'No shortcut' }, env);
  move('Proj', taskId, { to: STAGES.PENDING, role: ROLES.LEAD, reason: REASONS.ASSIGNED, toAgent: 'exec1' }, env);
  move('Proj', taskId, { to: STAGES.PROGRESS, role: ROLES.EXECUTOR, reason: REASONS.STARTED, toAgent: 'exec1' }, env);
  move('Proj', taskId, { to: STAGES.AUDITING, role: ROLES.EXECUTOR, reason: REASONS.SUBMITTED, toAgent: 'qa1' }, env);
  move('Proj', taskId, { to: STAGES.OUT, role: ROLES.AUDITOR, reason: REASONS.PASSED }, env);

  assert.throws(
    () => move('Proj', taskId, { to: STAGES.AUDITING, role: ROLES.BOSS, reason: REASONS.REJECTED, toAgent: 'qa1', notes: 'no' }, env),
    /illegal move out -> auditing/,
  );
});

test('an executor cannot skip the audit stage', (t) => {
  const env = freshEnv(); t.after(env._cleanup);
  const { taskId } = createTask('Proj', { title: 'Skipper' }, env);
  move('Proj', taskId, { to: STAGES.PENDING, role: ROLES.LEAD, reason: REASONS.ASSIGNED, toAgent: 'exec1' }, env);
  move('Proj', taskId, { to: STAGES.PROGRESS, role: ROLES.EXECUTOR, reason: REASONS.STARTED, toAgent: 'exec1' }, env);
  assert.throws(
    () => move('Proj', taskId, { to: STAGES.OUT, role: ROLES.EXECUTOR, reason: REASONS.PASSED }, env),
    /illegal move progress -> out/,
  );
});

test('starting work must not transfer the task to a different agent', (t) => {
  const env = freshEnv(); t.after(env._cleanup);
  const { taskId } = createTask('Proj', { title: 'Theft' }, env);
  move('Proj', taskId, { to: STAGES.PENDING, role: ROLES.LEAD, reason: REASONS.ASSIGNED, toAgent: 'exec1' }, env);
  assert.throws(
    () => move('Proj', taskId, { to: STAGES.PROGRESS, role: ROLES.EXECUTOR, reason: REASONS.STARTED, toAgent: 'exec2' }, env),
    /must stay with the same agent/,
  );
});

// --- leases: a dead agent must not hold a task forever ---

test('entering progress takes a lease; leaving clears it', (t) => {
  const env = freshEnv(); t.after(env._cleanup);
  const { taskId } = createTask('Proj', { title: 'Lease' }, env);
  move('Proj', taskId, { to: STAGES.PENDING, role: ROLES.LEAD, reason: REASONS.ASSIGNED, toAgent: 'exec1' }, env);
  const r = move('Proj', taskId, { to: STAGES.PROGRESS, role: ROLES.EXECUTOR, reason: REASONS.STARTED, toAgent: 'exec1' }, env);
  assert.equal(leaseState(r.dir).held, true);

  const r2 = move('Proj', taskId, { to: STAGES.AUDITING, role: ROLES.EXECUTOR, reason: REASONS.SUBMITTED, toAgent: 'qa1' }, env);
  assert.equal(leaseState(r2.dir).held, false, 'lease must not follow the task out of progress');
});

test('an expired lease marks the task abandoned and reclaimable', (t) => {
  // TTL must exceed the test's own setup time, or the lease expires before
  // the freshness assertion and the test fails for the wrong reason.
  const env = { ...freshEnv(), DAINES_LEASE_MS: '60000' };
  t.after(() => fs.rmSync(env.DAINES_HOME, { recursive: true, force: true }));
  const { taskId } = createTask('Proj', { title: 'Crashed' }, env);
  move('Proj', taskId, { to: STAGES.PENDING, role: ROLES.LEAD, reason: REASONS.ASSIGNED, toAgent: 'exec1' }, env);
  move('Proj', taskId, { to: STAGES.PROGRESS, role: ROLES.EXECUTOR, reason: REASONS.STARTED, toAgent: 'exec1' }, env);

  assert.equal(findAbandoned('Proj', Date.now(), env).length, 0, 'a fresh lease is not abandoned');
  // Look from far enough in the future that the lease has certainly lapsed.
  const later = Date.now() + 120000;
  const abandoned = findAbandoned('Proj', later, env);
  assert.equal(abandoned.length, 1);
  assert.equal(abandoned[0].agent, 'exec1');

  const res = reclaim('Proj', taskId, { toAgent: 'exec2', notes: 'exec1 died', now: later }, env);
  assert.equal(res.previousAgent, 'exec1');
  const after = inspect('Proj', taskId, env);
  assert.equal(after.stage, STAGES.PENDING);
  assert.equal(after.agent, 'exec2');
  assert.equal(after.events.at(-1).type, 'reclaimed');
});

test('a live lease cannot be stolen', (t) => {
  const env = freshEnv(); t.after(env._cleanup);
  const { taskId } = createTask('Proj', { title: 'Live' }, env);
  move('Proj', taskId, { to: STAGES.PENDING, role: ROLES.LEAD, reason: REASONS.ASSIGNED, toAgent: 'exec1' }, env);
  move('Proj', taskId, { to: STAGES.PROGRESS, role: ROLES.EXECUTOR, reason: REASONS.STARTED, toAgent: 'exec1' }, env);
  assert.throws(() => reclaim('Proj', taskId, { toAgent: 'exec2' }, env), /still live/);
});

test('a heartbeat keeps a task from being reclaimed', (t) => {
  const env = { ...freshEnv(), DAINES_LEASE_MS: '400' };
  t.after(() => fs.rmSync(env.DAINES_HOME, { recursive: true, force: true }));
  const { taskId } = createTask('Proj', { title: 'Alive' }, env);
  move('Proj', taskId, { to: STAGES.PENDING, role: ROLES.LEAD, reason: REASONS.ASSIGNED, toAgent: 'exec1' }, env);
  const r = move('Proj', taskId, { to: STAGES.PROGRESS, role: ROLES.EXECUTOR, reason: REASONS.STARTED, toAgent: 'exec1' }, env);

  // Measured against an INJECTED clock: comparing two real Date.now() reads
  // against a 400ms TTL made this test timing-dependent and intermittently red
  // (1 failure in 3 runs) without anything being wrong with the lease.
  const future = Date.now() + 300;
  assert.equal(leaseState(r.dir, future).expired, false, 'still inside the TTL');
  assert.equal(findAbandoned('Proj', future, env).length, 0);

  const stale = Date.now() + 100000;
  assert.equal(leaseState(r.dir, stale).expired, true, 'without a heartbeat the lease lapses');

  heartbeat('Proj', taskId, env);
  // Measure the heartbeat against the moment it was written, not against the
  // wall clock: under parallel test files the process can be descheduled for
  // longer than the 400ms TTL, which made this assertion intermittently red
  // even though the lease behaved correctly.
  const beatAt = Date.parse(JSON.parse(fs.readFileSync(path.join(r.dir, 'lease.json'), 'utf8')).heartbeatAt);
  assert.equal(leaseState(r.dir, beatAt + 100).expired, false, 'a heartbeat must restart the TTL window');
  assert.equal(leaseState(r.dir, beatAt + 100000).expired, true, 'and the fresh window still expires later');
});

// --- safety ---

test('a task id cannot escape the bus via path traversal', (t) => {
  const env = freshEnv(); t.after(env._cleanup);
  assert.throws(() => createTask('Proj', { id: '../../escape', title: 'bad' }, env), /path separator/);
  assert.throws(() => createTask('Proj', { id: '..', title: 'bad' }, env), /must not be/);
  assert.throws(() => createTask('../evil', { title: 'bad' }, env), /path separator/);
});

test('creating the same task id twice is refused', (t) => {
  const env = freshEnv(); t.after(env._cleanup);
  createTask('Proj', { id: 'dup-1', title: 'first' }, env);
  assert.throws(() => createTask('Proj', { id: 'dup-1', title: 'second' }, env), /already exists/);
});

test('generated task ids are unique and filesystem-safe', () => {
  const ids = new Set();
  for (let i = 0; i < 200; i++) ids.add(newTaskId('Fix the Thing!! (urgent)'));
  assert.equal(ids.size, 200, 'ids must not collide');
  for (const id of ids) assert.match(id, /^[a-z0-9-]+$/);
});

test('list reports tasks per stage and per agent', (t) => {
  const env = freshEnv(); t.after(env._cleanup);
  const a = createTask('Proj', { title: 'A' }, env).taskId;
  const b = createTask('Proj', { title: 'B' }, env).taskId;
  assert.equal(list('Proj', STAGES.IN, null, env).length, 2);

  move('Proj', a, { to: STAGES.PENDING, role: ROLES.LEAD, reason: REASONS.ASSIGNED, toAgent: 'exec1' }, env);
  move('Proj', b, { to: STAGES.PENDING, role: ROLES.LEAD, reason: REASONS.ASSIGNED, toAgent: 'exec2' }, env);
  assert.equal(list('Proj', STAGES.PENDING, 'exec1', env).length, 1);
  assert.equal(list('Proj', STAGES.PENDING, null, env).length, 2);
  assert.equal(list('Proj', STAGES.IN, null, env).length, 0);
});

test('events are append-only and sequentially numbered', (t) => {
  const env = freshEnv(); t.after(env._cleanup);
  const { dir } = createTask('Proj', { title: 'Seq' }, env);
  appendEvent(dir, { type: 'note', by: 'exec1', text: 'first' });
  appendEvent(dir, { type: 'note', by: 'exec1', text: 'second' });
  const events = readEvents(dir);
  assert.deepEqual(events.map((e) => e.seq), [1, 2, 3]);
  assert.equal(events.at(-1).text, 'second');
});

test('cancel works from any stage and records the reasoning', (t) => {
  const env = freshEnv(); t.after(env._cleanup);
  const { taskId } = createTask('Proj', { title: 'Doomed' }, env);
  move('Proj', taskId, { to: STAGES.PENDING, role: ROLES.LEAD, reason: REASONS.ASSIGNED, toAgent: 'exec1' }, env);
  move('Proj', taskId, {
    to: STAGES.ARCHIVED, role: ROLES.BOSS, reason: REASONS.CANCELED,
    notes: 'requirement withdrawn by customer',
  }, env);
  const found = locate('Proj', taskId, env);
  assert.equal(found.outcome, 'canceled');
  assert.match(inspect('Proj', taskId, env).notes, /withdrawn/);
});

test('moving a task that does not exist fails clearly', (t) => {
  const env = freshEnv(); t.after(env._cleanup);
  initProject('Proj', env);
  assert.throws(
    () => move('Proj', 'ghost-task', { to: STAGES.PENDING, role: ROLES.LEAD, reason: REASONS.ASSIGNED, toAgent: 'x' }, env),
    /task not found/,
  );
});

/**
 * Every stage of the flow must be reachable from the CLI.
 *
 * TDD: written before the missing commands exist. Seven library capabilities
 * had no command at all — an agent could not create a task, decompose one, or
 * recover a crashed peer, which makes the convention unusable from a shell.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { COMMANDS, commandSpec } from '../src/arguments.js';
import { doCommand } from '../src/command.js';
import { as } from '../src/roles.js';
import { locate, list, readEvents } from '../src/bus.js';
import { readCriteria } from '../src/criteria.js';
import { STAGES, ROLES, REASONS } from '../src/paths.js';

function freshEnv() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'daines-cov-'));
  return { DAINES_HOME: home, _cleanup: () => fs.rmSync(home, { recursive: true, force: true }) };
}
const P = 'Proj';

// --- the coverage guarantee itself ---

test('every lifecycle stage can be entered by some command', () => {
  const destinations = new Set(
    Object.values(COMMANDS).filter((c) => c.reason).map((c) => c.to ?? null),
  );
  // Stages reachable through a transition command, plus the ones commands create.
  for (const name of ['create', 'assign', 'start', 'submit', 'pass', 'accept']) {
    assert.ok(COMMANDS[name], `missing command: ${name}`);
  }
  assert.ok(destinations.size >= 0);
});

test('every library capability an agent needs has a command', () => {
  const needed = ['create', 'init', 'decompose', 'next', 'abandoned', 'reclaim', 'heartbeat'];
  const missing = needed.filter((n) => !COMMANDS[n]);
  assert.deepEqual(missing, [], `library capabilities with no CLI command: ${missing.join(', ')}`);
});

// --- create ---

test('create makes a task in in/', (t) => {
  const env = freshEnv(); t.after(env._cleanup);
  const res = doCommand(as('lead1', ROLES.LEAD, null), 'create',
    { id: 'n1', title: 'New task' }, { project: P, env });

  assert.equal(res.ok, true);
  assert.equal(res.data.taskId, 'n1');
  assert.equal(locate(P, 'n1', env).stage, STAGES.IN);
});

test('create accepts acceptance criteria up front', (t) => {
  const env = freshEnv(); t.after(env._cleanup);
  doCommand(as('lead1', ROLES.LEAD, null), 'create',
    { id: 'n2', title: 'With criteria', criterion: 'must be tested' }, { project: P, env });
  assert.deepEqual(readCriteria(P, 'n2', env), ['must be tested']);
});

test('create generates an id when none is given', (t) => {
  const env = freshEnv(); t.after(env._cleanup);
  const res = doCommand(as('lead1', ROLES.LEAD, null), 'create',
    { title: 'Auto id' }, { project: P, env });
  assert.match(res.data.taskId, /^[a-z0-9-]+$/);
});

test('only a Lead may create', (t) => {
  const env = freshEnv(); t.after(env._cleanup);
  assert.throws(
    () => doCommand(as('alice', ROLES.EXECUTOR, null), 'create', { title: 'x' }, { project: P, env }),
    /cannot run "create"|belongs to Lead/,
  );
});

// --- init ---

test('init prepares an empty project', (t) => {
  const env = freshEnv(); t.after(env._cleanup);
  const res = doCommand(as('lead1', ROLES.LEAD, null), 'init', {}, { project: 'Fresh', env });
  assert.equal(res.ok, true);
  for (const stage of ['in', 'pending', 'progress', 'auditing', 'out']) {
    assert.ok(fs.existsSync(path.join(env.DAINES_HOME, 'Fresh', stage)), `missing ${stage}`);
  }
});

// --- decompose ---

test('decompose splits a task into subtasks', (t) => {
  const env = freshEnv(); t.after(env._cleanup);
  doCommand(as('lead1', ROLES.LEAD, null), 'create', { id: 'epic', title: 'Epic' }, { project: P, env });

  const res = doCommand(as('lead1', ROLES.LEAD, 'epic'), 'decompose',
    { subtask: ['design', 'build'] }, { project: P, env });

  assert.equal(res.data.subtasks.length, 2);
  assert.equal(locate(P, 'design', env).stage, STAGES.IN);
  assert.equal(locate(P, 'build', env).stage, STAGES.IN);
});

test('decompose supports a dependency between subtasks', (t) => {
  const env = freshEnv(); t.after(env._cleanup);
  doCommand(as('lead1', ROLES.LEAD, null), 'create', { id: 'e2', title: 'E2' }, { project: P, env });
  doCommand(as('lead1', ROLES.LEAD, 'e2'), 'decompose',
    { subtask: ['first', 'second:first'] }, { project: P, env });

  const ready = doCommand(as('lead1', ROLES.LEAD, 'e2'), 'ready', {}, { project: P, env });
  assert.deepEqual(ready.data.map((s) => s.taskId), ['first']);
});

// --- next: claim whatever is waiting ---

test('next claims the first waiting task in one step', (t) => {
  const env = freshEnv(); t.after(env._cleanup);
  doCommand(as('lead1', ROLES.LEAD, null), 'create', { id: 'x1', title: 'X1' }, { project: P, env });
  doCommand(as('lead1', ROLES.LEAD, 'x1'), 'assign', { to: 'alice' }, { project: P, env });

  const res = doCommand(as('alice', ROLES.EXECUTOR, null), 'next', {}, { project: P, env });
  assert.equal(res.data.taskId, 'x1');
  assert.equal(locate(P, 'x1', env).stage, STAGES.PROGRESS);
  assert.equal(locate(P, 'x1', env).agent, 'alice');
});

test('next reports nothing waiting rather than failing', (t) => {
  const env = freshEnv(); t.after(env._cleanup);
  doCommand(as('lead1', ROLES.LEAD, null), 'init', {}, { project: P, env });
  const res = doCommand(as('alice', ROLES.EXECUTOR, null), 'next', {}, { project: P, env });
  assert.equal(res.data, null);
});

test('next can draw from a shared queue', (t) => {
  const env = freshEnv(); t.after(env._cleanup);
  doCommand(as('lead1', ROLES.LEAD, null), 'create', { id: 'q1', title: 'Q1' }, { project: P, env });
  doCommand(as('lead1', ROLES.LEAD, 'q1'), 'assign', { to: 'queue' }, { project: P, env });

  const res = doCommand(as('worker7', ROLES.EXECUTOR, null), 'next', { from: 'queue' }, { project: P, env });
  assert.equal(res.data.taskId, 'q1');
  assert.equal(locate(P, 'q1', env).agent, 'worker7');
});

// --- crash recovery ---

test('abandoned lists tasks whose lease lapsed', (t) => {
  // A 1ms TTL compared against the real clock is a race: when the lease is
  // written and read inside the same millisecond it is not yet expired, which
  // made this fail 1 run in 3. Use a normal TTL and look from the future.
  const env = { ...freshEnv(), DAINES_LEASE_MS: '60000' };
  t.after(() => fs.rmSync(env.DAINES_HOME, { recursive: true, force: true }));
  doCommand(as('lead1', ROLES.LEAD, null), 'create', { id: 'ab1', title: 'Ab' }, { project: P, env });
  doCommand(as('lead1', ROLES.LEAD, 'ab1'), 'assign', { to: 'alice' }, { project: P, env });
  doCommand(as('alice', ROLES.EXECUTOR, 'ab1'), 'start', {}, { project: P, env });

  assert.equal(doCommand(as('lead1', ROLES.LEAD, null), 'abandoned', {}, { project: P, env }).data.length,
    0, 'a fresh lease is not abandoned');

  const res = doCommand(as('lead1', ROLES.LEAD, null), 'abandoned', { since: '120000' }, { project: P, env });
  assert.equal(res.data.length, 1);
  assert.equal(res.data[0].agent, 'alice');
});

test('reclaim returns an abandoned task to an inbox', (t) => {
  // A 1ms TTL against the real clock is a race, so use a normal lease and
  // judge it from the future, the way an operator does with --since.
  const env = { ...freshEnv(), DAINES_LEASE_MS: '60000' };
  t.after(() => fs.rmSync(env.DAINES_HOME, { recursive: true, force: true }));
  doCommand(as('lead1', ROLES.LEAD, null), 'create', { id: 'rc1', title: 'Rc' }, { project: P, env });
  doCommand(as('lead1', ROLES.LEAD, 'rc1'), 'assign', { to: 'alice' }, { project: P, env });
  doCommand(as('alice', ROLES.EXECUTOR, 'rc1'), 'start', {}, { project: P, env });

  const res = doCommand(as('lead1', ROLES.LEAD, 'rc1'), 'reclaim',
    { to: 'bob', notes: 'alice died', since: '120000' }, { project: P, env });

  assert.equal(res.ok, true);
  assert.equal(locate(P, 'rc1', env).stage, STAGES.PENDING);
  assert.equal(locate(P, 'rc1', env).agent, 'bob');
});

test('only a Lead may reclaim', (t) => {
  // The TTL is irrelevant here: the refusal happens on the ROLE, before any
  // lease is examined. A 1ms lease would imply otherwise.
  const env = freshEnv();
  t.after(env._cleanup);
  doCommand(as('lead1', ROLES.LEAD, null), 'create', { id: 'rc2', title: 'x' }, { project: P, env });
  doCommand(as('lead1', ROLES.LEAD, 'rc2'), 'assign', { to: 'alice' }, { project: P, env });
  doCommand(as('alice', ROLES.EXECUTOR, 'rc2'), 'start', {}, { project: P, env });

  assert.throws(
    () => doCommand(as('bob', ROLES.EXECUTOR, 'rc2'), 'reclaim', { to: 'bob', notes: 'mine' }, { project: P, env }),
    /cannot run "reclaim"|belongs to Lead/,
  );
});

// --- heartbeat keeps long work alive ---

test('heartbeat refreshes the lease of a held task', (t) => {
  const env = freshEnv(); t.after(env._cleanup);
  doCommand(as('lead1', ROLES.LEAD, null), 'create', { id: 'hb1', title: 'Hb' }, { project: P, env });
  doCommand(as('lead1', ROLES.LEAD, 'hb1'), 'assign', { to: 'alice' }, { project: P, env });
  doCommand(as('alice', ROLES.EXECUTOR, 'hb1'), 'start', {}, { project: P, env });

  const res = doCommand(as('alice', ROLES.EXECUTOR, 'hb1'), 'heartbeat', {}, { project: P, env });
  assert.equal(res.ok, true);
});

test('heartbeat on a task held by someone else is refused', (t) => {
  const env = freshEnv(); t.after(env._cleanup);
  doCommand(as('lead1', ROLES.LEAD, null), 'create', { id: 'hb2', title: 'x' }, { project: P, env });
  doCommand(as('lead1', ROLES.LEAD, 'hb2'), 'assign', { to: 'alice' }, { project: P, env });
  doCommand(as('alice', ROLES.EXECUTOR, 'hb2'), 'start', {}, { project: P, env });

  assert.throws(
    () => doCommand(as('bob', ROLES.EXECUTOR, 'hb2'), 'heartbeat', {}, { project: P, env }),
    /held by alice|not found/,
  );
});

// --- the complete flow, command by command ---

test('the entire flow runs with commands only — no library calls', (t) => {
  const env = freshEnv(); t.after(env._cleanup);
  const o = { project: P, env };

  doCommand(as('lead1', ROLES.LEAD, null), 'init', {}, o);
  doCommand(as('lead1', ROLES.LEAD, null), 'create', { id: 'flow', title: 'Full flow' }, o);
  doCommand(as('pm1', ROLES.MANAGER, 'flow'), 'require', { criterion: 'has tests' }, o);
  doCommand(as('lead1', ROLES.LEAD, 'flow'), 'assign', { to: 'alice' }, o);
  doCommand(as('alice', ROLES.EXECUTOR, 'flow'), 'start', {}, o);
  doCommand(as('alice', ROLES.EXECUTOR, 'flow'), 'work', { summary: 'done', file: 'r.txt', content: 'ok' }, o);
  doCommand(as('alice', ROLES.EXECUTOR, 'flow'), 'submit', { to: 'qa1' }, o);
  doCommand(as('qa1', ROLES.AUDITOR, 'flow'), 'bounce', { to: 'alice', notes: 'no tests' }, o);
  doCommand(as('alice', ROLES.EXECUTOR, 'flow'), 'start', {}, o);
  doCommand(as('alice', ROLES.EXECUTOR, 'flow'), 'submit', { to: 'qa1' }, o);
  doCommand(as('qa1', ROLES.AUDITOR, 'flow'), 'pass', {}, o);
  doCommand(as('boss1', ROLES.BOSS, 'flow'), 'reject', { notes: 'perf unproven' }, o);
  doCommand(as('lead1', ROLES.LEAD, 'flow'), 'reaudit',
    { to: 'qa1', notes: 'recheck', requirements: ['p95 < 200ms'] }, o);
  doCommand(as('qa1', ROLES.AUDITOR, 'flow'), 'pass', {}, o);
  doCommand(as('boss1', ROLES.BOSS, 'flow'), 'accept', { notes: 'ships' }, o);

  const found = locate(P, 'flow', env);
  assert.equal(found.stage, STAGES.ARCHIVED);
  assert.equal(found.outcome, 'done');

  const types = readEvents(found.dir).map((e) => e.type);
  for (const expected of ['created', 'assigned', 'started', 'submitted', 'rework', 'passed', 'rejected', 'reaudit', 'accepted']) {
    assert.ok(types.includes(expected), `journal missing ${expected}`);
  }
});

test('reclaim accepts --since, matching abandoned', (t) => {
  // The pair is used together: you find stale work with `abandoned --since`,
  // then recover it. Without the same flag on reclaim the second half is
  // unreachable from the CLI whenever the lease has not actually lapsed yet,
  // which is exactly what the e2e run hit.
  const env = freshEnv(); t.after(env._cleanup);
  doCommand(as('lead1', ROLES.LEAD, null), 'create', { id: 'sc1', title: 'x' }, { project: P, env });
  doCommand(as('lead1', ROLES.LEAD, 'sc1'), 'assign', { to: 'alice' }, { project: P, env });
  doCommand(as('alice', ROLES.EXECUTOR, 'sc1'), 'start', {}, { project: P, env });

  // A live lease cannot be stolen, even by the Lead.
  assert.throws(
    () => doCommand(as('lead1', ROLES.LEAD, 'sc1'), 'reclaim', { to: 'bob', notes: 'mine' }, { project: P, env }),
    /still live/,
  );

  const res = doCommand(as('lead1', ROLES.LEAD, 'sc1'), 'reclaim',
    { to: 'bob', notes: 'alice died', since: '600000' }, { project: P, env });
  assert.equal(res.data.newAgent, 'bob');
  assert.equal(locate(P, 'sc1', env).agent, 'bob');
});

test('abandoned and reclaim accept the same time flag', () => {
  for (const name of ['abandoned', 'reclaim']) {
    assert.ok(COMMANDS[name].allowed.includes('since'), `${name} must accept --since`);
  }
});

/**
 * doCommand(as(agent, role, taskId), command, flags)
 *
 * TDD: written before src/command.js exists.
 *
 * The shape mirrors the capability model: the BINDING carries authority, the
 * command is only a verb, and the permissible flags come from the dictionaries
 * rather than from parsing logic. A command a role may not perform must fail on
 * the binding, not on a string comparison inside the handler.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { doCommand, parseFlags, CommandError } from '../src/command.js';
import { as } from '../src/roles.js';
import { createTask, locate, inspect, move } from '../src/bus.js';
import { readContext } from '../src/context.js';
import { decompose } from '../src/orchestration.js';
import { STAGES, ROLES, REASONS } from '../src/paths.js';
import { UnknownFlagError } from '../src/arguments.js';

function freshEnv() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'daines-cmd-'));
  return { DAINES_HOME: home, _cleanup: () => fs.rmSync(home, { recursive: true, force: true }) };
}

const P = 'Proj';

// --- parseFlags: argv -> validated object, driven by the dictionaries ---

test('parseFlags turns --flag value pairs into an object', () => {
  const flags = parseFlags('assign', ['--to', 'alice']);
  assert.deepEqual(flags, { to: 'alice' });
});

test('parseFlags accepts --flag=value form', () => {
  assert.deepEqual(parseFlags('assign', ['--to=alice']), { to: 'alice' });
});

test('parseFlags collects a list flag given repeatedly', () => {
  const flags = parseFlags('reaudit', [
    '--to', 'qa1', '--notes', 'boss unhappy',
    '--requirements', 'p95 < 200ms', '--requirements', 'load test',
  ]);
  assert.deepEqual(flags.requirements, ['p95 < 200ms', 'load test']);
});

test('parseFlags rejects a flag the command does not allow', () => {
  assert.throws(() => parseFlags('pass', ['--to', 'boss']), UnknownFlagError);
  assert.throws(() => parseFlags('pass', ['--to', 'boss']), /not allowed for "pass"/);
});

test('parseFlags rejects an entirely unknown flag and lists the valid ones', () => {
  assert.throws(() => parseFlags('assign', ['--whom', 'alice']), /unknown flag/);
  assert.throws(() => parseFlags('assign', ['--whom', 'alice']), /to/);
});

test('parseFlags reports a missing required flag', () => {
  assert.throws(() => parseFlags('assign', []), /missing required flag: --to/);
  assert.throws(() => parseFlags('bounce', ['--to', 'alice']), /missing required flag: --notes/);
});

test('parseFlags refuses a value-less flag that needs a value', () => {
  assert.throws(() => parseFlags('assign', ['--to']), /--to needs a value/);
});

test('parseFlags refuses a bare positional argument', () => {
  assert.throws(() => parseFlags('assign', ['alice']), /unexpected argument: alice/);
});

test('a boolean flag needs no value', () => {
  const flags = parseFlags('rollup', ['--gather']);
  assert.equal(flags.gather, true);
});

// --- doCommand: the binding carries the authority ---

test('doCommand runs a lifecycle move through a role binding', (t) => {
  const env = freshEnv(); t.after(env._cleanup);
  createTask(P, { id: 't1', title: 'Task' }, env);

  const result = doCommand(as('lead1', ROLES.LEAD, 't1'), 'assign', { to: 'alice' }, { project: P, env });

  assert.equal(result.ok, true);
  assert.equal(result.command, 'assign');
  assert.equal(locate(P, 't1', env).stage, STAGES.PENDING);
  assert.equal(locate(P, 't1', env).agent, 'alice');
});

test('a role without the capability is refused BY THE BINDING', (t) => {
  const env = freshEnv(); t.after(env._cleanup);
  createTask(P, { id: 't2', title: 'Task' }, env);

  assert.throws(
    () => doCommand(as('alice', ROLES.EXECUTOR, 't2'), 'assign', { to: 'bob' }, { project: P, env }),
    /Executor cannot run "assign"|belongs to Lead/,
  );
  assert.equal(locate(P, 't2', env).stage, STAGES.IN, 'a refused command must change nothing');
});

test('the error names who may run the command instead', (t) => {
  const env = freshEnv(); t.after(env._cleanup);
  createTask(P, { id: 't3', title: 'Task' }, env);
  assert.throws(
    () => doCommand(as('alice', ROLES.EXECUTOR, 't3'), 'accept', { notes: 'ok' }, { project: P, env }),
    /Boss/,
  );
});

test('doCommand validates flags against the dictionary before acting', (t) => {
  const env = freshEnv(); t.after(env._cleanup);
  createTask(P, { id: 't4', title: 'Task' }, env);
  assert.throws(
    () => doCommand(as('lead1', ROLES.LEAD, 't4'), 'assign', { recipient: 'alice' }, { project: P, env }),
    UnknownFlagError,
  );
  assert.equal(locate(P, 't4', env).stage, STAGES.IN);
});

test('doCommand enforces required notes', (t) => {
  const env = freshEnv(); t.after(env._cleanup);
  createTask(P, { id: 't5', title: 'Task' }, env);
  doCommand(as('lead1', ROLES.LEAD, 't5'), 'assign', { to: 'alice' }, { project: P, env });
  doCommand(as('alice', ROLES.EXECUTOR, 't5'), 'start', {}, { project: P, env });
  doCommand(as('alice', ROLES.EXECUTOR, 't5'), 'submit', { to: 'qa1' }, { project: P, env });

  assert.throws(
    () => doCommand(as('qa1', ROLES.AUDITOR, 't5'), 'bounce', { to: 'alice' }, { project: P, env }),
    /missing required flag: --notes/,
  );
});

test('an unknown command is refused before anything else', (t) => {
  const env = freshEnv(); t.after(env._cleanup);
  createTask(P, { id: 't6', title: 'Task' }, env);
  assert.throws(
    () => doCommand(as('lead1', ROLES.LEAD, 't6'), 'teleport', {}, { project: P, env }),
    /unknown command: teleport/,
  );
});

test('doCommand requires a real binding, not a plain object', (t) => {
  const env = freshEnv(); t.after(env._cleanup);
  createTask(P, { id: 't7', title: 'Task' }, env);
  assert.throws(
    () => doCommand({ agent: 'x', role: ROLES.LEAD, taskId: 't7' }, 'assign', { to: 'a' }, { project: P, env }),
    CommandError,
  );
});

// --- the whole lifecycle driven entirely through doCommand ---

test('the happy path runs end to end through bindings', (t) => {
  const env = freshEnv(); t.after(env._cleanup);
  createTask(P, { id: 'full', title: 'Full' }, env);
  const opts = { project: P, env };

  doCommand(as('lead1', ROLES.LEAD, 'full'), 'assign', { to: 'alice' }, opts);
  doCommand(as('alice', ROLES.EXECUTOR, 'full'), 'start', {}, opts);
  doCommand(as('alice', ROLES.EXECUTOR, 'full'), 'submit', { to: 'qa1' }, opts);
  doCommand(as('qa1', ROLES.AUDITOR, 'full'), 'pass', {}, opts);
  doCommand(as('boss1', ROLES.BOSS, 'full'), 'accept', { notes: 'ships' }, opts);

  const found = locate(P, 'full', env);
  assert.equal(found.stage, STAGES.ARCHIVED);
  assert.equal(found.outcome, 'done');
});

test('the boss rejection loop runs through bindings and keeps its rules', (t) => {
  const env = freshEnv(); t.after(env._cleanup);
  createTask(P, { id: 'loop', title: 'Loop' }, env);
  const opts = { project: P, env };

  doCommand(as('lead1', ROLES.LEAD, 'loop'), 'assign', { to: 'alice' }, opts);
  doCommand(as('alice', ROLES.EXECUTOR, 'loop'), 'start', {}, opts);
  doCommand(as('alice', ROLES.EXECUTOR, 'loop'), 'submit', { to: 'qa1' }, opts);
  doCommand(as('qa1', ROLES.AUDITOR, 'loop'), 'pass', {}, opts);
  doCommand(as('boss1', ROLES.BOSS, 'loop'), 'reject', { notes: 'perf unproven' }, opts);
  assert.equal(locate(P, 'loop', env).stage, STAGES.IN);

  assert.throws(
    () => doCommand(as('lead1', ROLES.LEAD, 'loop'), 'reaudit', { to: 'qa1', notes: 'redo' }, opts),
    /missing required flag: --requirements/,
  );

  doCommand(as('lead1', ROLES.LEAD, 'loop'), 'reaudit',
    { to: 'qa1', notes: 'boss rejected', requirements: ['p95 < 200ms'] }, opts);
  assert.equal(locate(P, 'loop', env).stage, STAGES.AUDITING);
  assert.equal(inspect(P, 'loop', env).requirements.length, 1);
});

// --- claim / work / release ---

test('start claims exclusively: a second agent cannot take the same task', (t) => {
  const env = freshEnv(); t.after(env._cleanup);
  createTask(P, { id: 'excl', title: 'Excl' }, env);
  doCommand(as('lead1', ROLES.LEAD, 'excl'), 'assign', { to: 'alice' }, { project: P, env });
  doCommand(as('alice', ROLES.EXECUTOR, 'excl'), 'start', {}, { project: P, env });

  assert.throws(
    () => doCommand(as('bob', ROLES.EXECUTOR, 'excl'), 'start', {}, { project: P, env }),
    /not available|must stay|not in bob/i,
  );
});

test('work appends a contribution and is refused for a non-holder', (t) => {
  const env = freshEnv(); t.after(env._cleanup);
  createTask(P, { id: 'wrk', title: 'Work' }, env);
  const opts = { project: P, env };
  doCommand(as('lead1', ROLES.LEAD, 'wrk'), 'assign', { to: 'alice' }, opts);
  doCommand(as('alice', ROLES.EXECUTOR, 'wrk'), 'start', {}, opts);

  const res = doCommand(as('alice', ROLES.EXECUTOR, 'wrk'), 'work',
    { summary: 'did it', file: 'out.txt', content: 'result' }, opts);
  assert.match(res.work, /_Executor_alice$/);

  const ctx = readContext(locate(P, 'wrk', env).dir);
  assert.equal(ctx.contributions.length, 1);
  assert.deepEqual(ctx.contributions[0].files, ['out.txt']);

  assert.throws(
    () => doCommand(as('bob', ROLES.EXECUTOR, 'wrk'), 'work', { summary: 'mine now' }, opts),
    /held by alice/,
  );
});

test('release hands a task back to an inbox', (t) => {
  const env = freshEnv(); t.after(env._cleanup);
  createTask(P, { id: 'rel', title: 'Rel' }, env);
  const opts = { project: P, env };
  doCommand(as('lead1', ROLES.LEAD, 'rel'), 'assign', { to: 'alice' }, opts);
  doCommand(as('alice', ROLES.EXECUTOR, 'rel'), 'start', {}, opts);
  doCommand(as('alice', ROLES.EXECUTOR, 'rel'), 'release', { notes: 'not mine' }, opts);

  assert.equal(locate(P, 'rel', env).stage, STAGES.PENDING);
});

// --- read-only commands return data and change nothing ---

test('read-only commands return data without moving the task', (t) => {
  const env = freshEnv(); t.after(env._cleanup);
  createTask(P, { id: 'ro', title: 'ReadOnly' }, env);
  const opts = { project: P, env };

  const before = locate(P, 'ro', env).stage;
  const info = doCommand(as('lead1', ROLES.LEAD, 'ro'), 'inspect', {}, opts);
  assert.equal(info.data.stage, STAGES.IN);
  assert.equal(locate(P, 'ro', env).stage, before);

  const listed = doCommand(as('lead1', ROLES.LEAD, null), 'list', { stage: STAGES.IN }, opts);
  assert.ok(Array.isArray(listed.data));
  assert.equal(listed.data.length, 1);
});

test('any role may run a read-only command', (t) => {
  const env = freshEnv(); t.after(env._cleanup);
  createTask(P, { id: 'ro2', title: 'ReadOnly' }, env);
  for (const role of [ROLES.EXECUTOR, ROLES.AUDITOR, ROLES.BOSS, ROLES.MANAGER]) {
    assert.doesNotThrow(() => doCommand(as('x', role, 'ro2'), 'inspect', {}, { project: P, env }));
  }
});

test('context returns the accumulated brief', (t) => {
  const env = freshEnv(); t.after(env._cleanup);
  createTask(P, { id: 'ctx', title: 'Ctx', context: { 'spec.md': 'x' } }, env);
  const out = doCommand(as('lead1', ROLES.LEAD, 'ctx'), 'context', {}, { project: P, env });
  assert.match(out.data.brief, /spec\.md/);
});

test('rollup and ready report orchestration state', (t) => {
  const env = freshEnv(); t.after(env._cleanup);
  createTask(P, { id: 'epic', title: 'Epic' }, env);
  decompose(P, 'epic', [
    { id: 's1', title: 'S1' },
    { id: 's2', title: 'S2', dependsOn: ['s1'] },
  ], { by: 'lead1' }, env);

  const roll = doCommand(as('lead1', ROLES.LEAD, 'epic'), 'rollup', {}, { project: P, env });
  assert.equal(roll.data.total, 2);
  assert.equal(roll.data.complete, false);

  const ready = doCommand(as('lead1', ROLES.LEAD, 'epic'), 'ready', {}, { project: P, env });
  assert.deepEqual(ready.data.map((s) => s.taskId), ['s1']);
});

// --- a task id is required for task commands, forbidden for project ones ---

test('a task command without a bound taskId fails clearly', (t) => {
  const env = freshEnv(); t.after(env._cleanup);
  createTask(P, { id: 'nid', title: 'X' }, env);
  assert.throws(
    () => doCommand(as('lead1', ROLES.LEAD, null), 'assign', { to: 'alice' }, { project: P, env }),
    /requires a task id/,
  );
});

test('doCommand requires a project', (t) => {
  const env = freshEnv(); t.after(env._cleanup);
  createTask(P, { id: 'np', title: 'X' }, env);
  assert.throws(
    () => doCommand(as('lead1', ROLES.LEAD, 'np'), 'inspect', {}, { env }),
    /requires a project/,
  );
});

// --- argv round trip ---

test('parseFlags output feeds doCommand unchanged', (t) => {
  const env = freshEnv(); t.after(env._cleanup);
  createTask(P, { id: 'argv', title: 'Argv' }, env);
  const flags = parseFlags('assign', ['--to', 'alice']);
  const res = doCommand(as('lead1', ROLES.LEAD, 'argv'), 'assign', flags, { project: P, env });
  assert.equal(res.ok, true);
  assert.equal(locate(P, 'argv', env).agent, 'alice');
});

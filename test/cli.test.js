/**
 * The CLI binary, exercised by SPAWNING it.
 *
 * Module-level tests cannot prove the path a user takes: argv splitting, env
 * fallbacks, exit codes and stderr only exist in the real process.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createTask } from '../src/bus.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN = path.join(ROOT, 'bin', 'daines.js');

function freshHome() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'daines-cli-'));
}

function run(home, args, extraEnv = {}) {
  const res = spawnSync(process.execPath, [BIN, ...args], {
    encoding: 'utf8',
    env: { ...process.env, DAINES_HOME: home, ...extraEnv },
  });
  return { code: res.status, out: res.stdout ?? '', err: res.stderr ?? '' };
}

test('--help lists every command and exits 0', () => {
  const home = freshHome();
  const { code, out } = run(home, ['--help']);
  assert.equal(code, 0);
  for (const cmd of ['assign', 'start', 'submit', 'pass', 'bounce', 'accept', 'reject', 'reaudit']) {
    assert.match(out, new RegExp(`\\b${cmd}\\b`), `help must mention ${cmd}`);
  }
  fs.rmSync(home, { recursive: true, force: true });
});

test('a task can be driven through the lifecycle entirely from the CLI', (t) => {
  const home = freshHome(); t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const env = { DAINES_HOME: home };
  createTask('Web', { id: 'c1', title: 'CLI task' }, env);
  const base = ['--project', 'Web', '--task', 'c1'];

  assert.equal(run(home, [...base, '--agent', 'lead1', '--role', 'Lead', 'assign', '--to', 'alice']).code, 0);
  assert.equal(run(home, [...base, '--agent', 'alice', '--role', 'Executor', 'start']).code, 0);
  assert.equal(run(home, [...base, '--agent', 'alice', '--role', 'Executor', 'submit', '--to', 'qa1']).code, 0);
  assert.equal(run(home, [...base, '--agent', 'qa1', '--role', 'Auditor', 'pass']).code, 0);
  const done = run(home, [...base, '--agent', 'boss1', '--role', 'Boss', 'accept', '--notes', 'ships']);
  assert.equal(done.code, 0);

  const inspected = run(home, [...base, '--agent', 'lead1', '--role', 'Lead', 'inspect']);
  const data = JSON.parse(inspected.out);
  assert.equal(data.stage, 'archived');
  assert.equal(data.outcome, 'done');
});

test('a role without the capability is refused with a non-zero exit', (t) => {
  const home = freshHome(); t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  createTask('Web', { id: 'c2', title: 'x' }, { DAINES_HOME: home });

  const res = run(home, ['--project', 'Web', '--task', 'c2', '--agent', 'alice', '--role', 'Executor', 'assign', '--to', 'bob']);
  assert.equal(res.code, 1);
  assert.match(res.err, /belongs to Lead/);
});

test('a flag not allowed for the command is rejected and usage is shown once', (t) => {
  const home = freshHome(); t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  createTask('Web', { id: 'c3', title: 'x' }, { DAINES_HOME: home });

  const res = run(home, ['--project', 'Web', '--task', 'c3', '--agent', 'qa1', '--role', 'Auditor', 'pass', '--to', 'boss']);
  assert.equal(res.code, 1);
  assert.match(res.err, /not allowed for "pass"/);
  assert.equal(res.err.match(/daines pass/g).length, 1, 'usage must not be printed twice');
});

test('a missing required flag prints usage exactly once', (t) => {
  const home = freshHome(); t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  createTask('Web', { id: 'c4', title: 'x' }, { DAINES_HOME: home });

  const res = run(home, ['--project', 'Web', '--task', 'c4', '--agent', 'lead1', '--role', 'Lead', 'assign']);
  assert.equal(res.code, 1);
  assert.match(res.err, /missing required flag: --to/);
  assert.equal(res.err.match(/daines assign/g).length, 1);
});

test('global flags fall back to environment variables', (t) => {
  const home = freshHome(); t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  createTask('Web', { id: 'c5', title: 'x' }, { DAINES_HOME: home });

  const res = run(home, ['assign', '--to', 'alice'], {
    DAINES_PROJECT: 'Web', DAINES_AGENT: 'lead1', DAINES_ROLE: 'Lead', DAINES_TASK: 'c5',
  });
  assert.equal(res.code, 0, res.err);
  assert.match(res.out, /"to": "pending"/);
});

test('an unknown command exits 2 and lists the real ones', () => {
  const home = freshHome();
  const res = run(home, ['--project', 'Web', '--agent', 'a', '--role', 'Lead', 'teleport']);
  assert.equal(res.code, 2);
  assert.match(res.err, /unknown command: teleport/);
  assert.match(res.err, /assign/);
  fs.rmSync(home, { recursive: true, force: true });
});

test('a missing global flag exits 2 before touching the bus', () => {
  const home = freshHome();
  const res = run(home, ['--agent', 'a', '--role', 'Lead', 'inspect']);
  assert.equal(res.code, 2);
  assert.match(res.err, /--project is required/);
  fs.rmSync(home, { recursive: true, force: true });
});

test('an unknown role is rejected with the valid set', () => {
  const home = freshHome();
  const res = run(home, ['--project', 'W', '--agent', 'a', '--role', 'Intern', 'inspect', '--task', 'x']);
  assert.equal(res.code, 2);
  assert.match(res.err, /unknown role: Intern/);
  assert.match(res.err, /Executor/);
  fs.rmSync(home, { recursive: true, force: true });
});

test('--flag=value form works through the binary', (t) => {
  const home = freshHome(); t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  createTask('Web', { id: 'c6', title: 'x' }, { DAINES_HOME: home });

  const res = run(home, ['--project=Web', '--task=c6', '--agent=lead1', '--role=Lead', 'assign', '--to=alice']);
  assert.equal(res.code, 0, res.err);
});

test('a repeated list flag reaches the bus as a list', (t) => {
  const home = freshHome(); t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const env = { DAINES_HOME: home };
  createTask('Web', { id: 'c7', title: 'x' }, env);
  const base = ['--project', 'Web', '--task', 'c7'];

  run(home, [...base, '--agent', 'lead1', '--role', 'Lead', 'assign', '--to', 'alice']);
  run(home, [...base, '--agent', 'alice', '--role', 'Executor', 'start']);
  run(home, [...base, '--agent', 'alice', '--role', 'Executor', 'submit', '--to', 'qa1']);
  run(home, [...base, '--agent', 'qa1', '--role', 'Auditor', 'pass']);
  run(home, [...base, '--agent', 'boss1', '--role', 'Boss', 'reject', '--notes', 'perf unproven']);

  const res = run(home, [...base, '--agent', 'lead1', '--role', 'Lead', 'reaudit',
    '--to', 'qa1', '--notes', 'boss rejected',
    '--requirements', 'p95 < 200ms', '--requirements', 'load test']);
  assert.equal(res.code, 0, res.err);

  const data = JSON.parse(run(home, [...base, '--agent', 'lead1', '--role', 'Lead', 'inspect']).out);
  assert.equal(data.requirements.length, 2);
});

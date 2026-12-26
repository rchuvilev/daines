/**
 * Exclusive ownership: a task must never be processed or enriched by more
 * than one agent at a time.
 *
 * Written TDD-first. These tests describe the guarantee; several of them fail
 * against the implementation as it stands, which is the point — the gaps they
 * expose are real holes in the exclusivity story, not test artifacts.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  createTask, move, locate, locateAll, list, inspect, readEvents, reclaim,
} from '../src/bus.js';
import { claim, assertOwner, OwnershipError } from '../src/ownership.js';
import { openWork, addResult, closeWork, readContext } from '../src/context.js';
import { STAGES, ROLES, REASONS } from '../src/paths.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const RACER = path.join(HERE, 'helpers', 'racer.mjs');

function freshEnv() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'daines-excl-'));
  return { DAINES_HOME: home, _cleanup: () => fs.rmSync(home, { recursive: true, force: true }) };
}

function seedPending(env, project, taskId, agent) {
  createTask(project, { id: taskId, title: taskId }, env);
  move(project, taskId, { to: STAGES.PENDING, role: ROLES.LEAD, reason: REASONS.ASSIGNED, toAgent: agent }, env);
}

// --- 1. single home: the structural invariant ---

test('a task occupies exactly one directory at every step of its life', (t) => {
  const env = freshEnv(); t.after(env._cleanup);
  const id = 'solo-1';
  seedPending(env, 'P', id, 'alice');
  assert.equal(locateAll('P', id, env).length, 1);

  move('P', id, { to: STAGES.PROGRESS, role: ROLES.EXECUTOR, reason: REASONS.STARTED, toAgent: 'alice' }, env);
  assert.equal(locateAll('P', id, env).length, 1);

  move('P', id, { to: STAGES.AUDITING, role: ROLES.EXECUTOR, reason: REASONS.SUBMITTED, toAgent: 'qa1' }, env);
  assert.equal(locateAll('P', id, env).length, 1);
});

// --- 2. in-process contention ---

test('two executors cannot both start the same pending task', (t) => {
  const env = freshEnv(); t.after(env._cleanup);
  seedPending(env, 'P', 'race-1', 'alice');

  const start = (agent) => move('P', 'race-1', { to: STAGES.PROGRESS, role: ROLES.EXECUTOR, reason: REASONS.STARTED, toAgent: agent }, env);
  start('alice');
  assert.throws(() => start('alice'), /task not found|lost race|illegal move/);
  assert.equal(locateAll('P', 'race-1', env).length, 1);
});

test('an agent cannot start a task sitting in another agent inbox', (t) => {
  const env = freshEnv(); t.after(env._cleanup);
  seedPending(env, 'P', 'mine-1', 'alice');
  assert.throws(
    () => move('P', 'mine-1', { to: STAGES.PROGRESS, role: ROLES.EXECUTOR, reason: REASONS.STARTED, toAgent: 'bob' }, env),
    /must stay with the same agent/,
  );
  assert.equal(locate('P', 'mine-1', env).agent, 'alice');
});

// --- 3. ownership assertions guard ENRICHMENT, not just movement ---

test('only the holder may write work into a task in progress', (t) => {
  const env = freshEnv(); t.after(env._cleanup);
  seedPending(env, 'P', 'own-1', 'alice');
  move('P', 'own-1', { to: STAGES.PROGRESS, role: ROLES.EXECUTOR, reason: REASONS.STARTED, toAgent: 'alice' }, env);

  assert.doesNotThrow(() => assertOwner('P', 'own-1', 'alice', env));
  assert.throws(() => assertOwner('P', 'own-1', 'bob', env), OwnershipError);
  assert.throws(() => assertOwner('P', 'own-1', 'bob', env), /held by alice/);
});

test('a non-holder is refused when opening a work folder', (t) => {
  const env = freshEnv(); t.after(env._cleanup);
  seedPending(env, 'P', 'own-2', 'alice');
  const started = move('P', 'own-2', { to: STAGES.PROGRESS, role: ROLES.EXECUTOR, reason: REASONS.STARTED, toAgent: 'alice' }, env);

  const ok = openWork(started.dir, { role: ROLES.EXECUTOR, agentId: 'alice', project: 'P', taskId: 'own-2', env });
  assert.ok(ok.dir);
  assert.throws(
    () => openWork(started.dir, { role: ROLES.EXECUTOR, agentId: 'bob', project: 'P', taskId: 'own-2', env }),
    /held by alice/,
    'a bystander must not enrich a task it does not hold',
  );
});

test('work written while unowned is still attributable, but ownership is checked when asked', (t) => {
  const env = freshEnv(); t.after(env._cleanup);
  const { dir } = createTask('P', { id: 'own-3', title: 'x' }, env);
  // in/ has no holder: enrichment without a project/taskId stays permitted,
  // because the Lead composes tasks there before assignment.
  assert.doesNotThrow(() => openWork(dir, { role: ROLES.LEAD, agentId: 'lead1' }));
});

// --- 4. claim(): the one-call exclusive take ---

test('claim moves a task to the caller and returns an exclusive handle', (t) => {
  const env = freshEnv(); t.after(env._cleanup);
  seedPending(env, 'P', 'claim-1', 'alice');

  const handle = claim('P', 'claim-1', 'alice', env);
  assert.equal(handle.taskId, 'claim-1');
  assert.equal(handle.agent, 'alice');
  assert.equal(locate('P', 'claim-1', env).stage, STAGES.PROGRESS);
  assert.equal(locate('P', 'claim-1', env).agent, 'alice');
});

test('a second claim on an already-claimed task fails', (t) => {
  const env = freshEnv(); t.after(env._cleanup);
  seedPending(env, 'P', 'claim-2', 'alice');
  claim('P', 'claim-2', 'alice', env);
  assert.throws(() => claim('P', 'claim-2', 'alice', env), /not available|not found|already/i);
});

test('claiming from another agent inbox is refused', (t) => {
  const env = freshEnv(); t.after(env._cleanup);
  seedPending(env, 'P', 'claim-3', 'alice');
  assert.throws(() => claim('P', 'claim-3', 'bob', env), /not in bob|must stay|not available/i);
  assert.equal(locate('P', 'claim-3', env).agent, 'alice');
});

// --- 5. the real proof: separate OS processes racing ---

test('under real multi-process contention exactly one agent wins each task', async (t) => {
  const env = freshEnv(); t.after(env._cleanup);
  const TASKS = 40;
  const AGENTS = ['a1', 'a2', 'a3', 'a4', 'a5'];

  // Every agent shares one inbox name so all of them race for the same tasks.
  for (let i = 0; i < TASKS; i++) seedPending(env, 'P', `t-${i}`, 'shared');

  const results = await Promise.all(
    AGENTS.map((agent) => new Promise((resolve) => {
      const child = fork(RACER, [], {
        env: { ...process.env, DAINES_HOME: env.DAINES_HOME, RACER_AGENT: agent, RACER_TASKS: String(TASKS), RACER_PROJECT: 'P' },
      });
      let payload = null;
      child.on('message', (m) => { payload = m; });
      child.on('exit', () => resolve(payload ?? { agent, won: [], errors: ['no message'] }));
    })),
  );

  const allWon = results.flatMap((r) => r.won);
  const unique = new Set(allWon);
  assert.equal(unique.size, allWon.length, `a task was claimed twice: ${allWon.length - unique.size} duplicate(s)`);
  assert.equal(allWon.length, TASKS, `expected ${TASKS} claims total, got ${allWon.length}`);

  // And the filesystem agrees: one home each, exactly one owner.
  for (let i = 0; i < TASKS; i++) {
    const homes = locateAll('P', `t-${i}`, env);
    assert.equal(homes.length, 1, `t-${i} lives in ${homes.length} places`);
    assert.equal(homes[0].stage, STAGES.PROGRESS);
  }
  const owners = list('P', STAGES.PROGRESS, null, env);
  assert.equal(owners.length, TASKS);
});

test('concurrent enrichment never interleaves two agents into one work folder', async (t) => {
  const env = freshEnv(); t.after(env._cleanup);
  seedPending(env, 'P', 'enrich-1', 'shared');

  const results = await Promise.all(['e1', 'e2', 'e3'].map((agent) => new Promise((resolve) => {
    const child = fork(RACER, [], {
      env: { ...process.env, DAINES_HOME: env.DAINES_HOME, RACER_AGENT: agent, RACER_MODE: 'enrich', RACER_TASKS: '1', RACER_PROJECT: 'P' },
    });
    let payload = null;
    child.on('message', (m) => { payload = m; });
    child.on('exit', () => resolve(payload ?? { agent, won: [], errors: ['no message'] }));
  })));

  const winners = results.filter((r) => r.won.length > 0);
  assert.equal(winners.length, 1, 'exactly one agent may enrich the task');

  const dir = locate('P', 'enrich-1', env).dir;
  const ctx = readContext(dir);
  const contributors = new Set(ctx.contributions.map((c) => c.agentId));
  assert.equal(contributors.size, 1, `work folders came from ${[...contributors].join(', ')}`);
});

// --- 6. handing over releases exclusivity cleanly ---

test('submitting transfers ownership: the old holder loses write rights', (t) => {
  const env = freshEnv(); t.after(env._cleanup);
  seedPending(env, 'P', 'hand-1', 'alice');
  move('P', 'hand-1', { to: STAGES.PROGRESS, role: ROLES.EXECUTOR, reason: REASONS.STARTED, toAgent: 'alice' }, env);
  move('P', 'hand-1', { to: STAGES.AUDITING, role: ROLES.EXECUTOR, reason: REASONS.SUBMITTED, toAgent: 'qa1' }, env);

  assert.doesNotThrow(() => assertOwner('P', 'hand-1', 'qa1', env));
  assert.throws(() => assertOwner('P', 'hand-1', 'alice', env), /held by qa1/);
});

test('a reclaimed task can be taken by a new agent and not by the dead one', (t) => {
  const env = { ...freshEnv(), DAINES_LEASE_MS: '60000' };
  t.after(() => fs.rmSync(env.DAINES_HOME, { recursive: true, force: true }));
  seedPending(env, 'P', 'dead-1', 'alice');
  move('P', 'dead-1', { to: STAGES.PROGRESS, role: ROLES.EXECUTOR, reason: REASONS.STARTED, toAgent: 'alice' }, env);

  reclaim('P', 'dead-1', { toAgent: 'bob', notes: 'alice died', now: Date.now() + 120000 }, env);

  assert.equal(locate('P', 'dead-1', env).agent, 'bob');
  assert.equal(locate('P', 'dead-1', env).stage, STAGES.PENDING);
  assert.throws(
    () => move('P', 'dead-1', { to: STAGES.PROGRESS, role: ROLES.EXECUTOR, reason: REASONS.STARTED, toAgent: 'alice' }, env),
    /must stay with the same agent/,
  );
});

// --- 7. the journal proves exclusivity after the fact ---

test('the journal shows a single unbroken chain of custody', (t) => {
  const env = freshEnv(); t.after(env._cleanup);
  seedPending(env, 'P', 'chain-1', 'alice');
  move('P', 'chain-1', { to: STAGES.PROGRESS, role: ROLES.EXECUTOR, reason: REASONS.STARTED, toAgent: 'alice' }, env);
  move('P', 'chain-1', { to: STAGES.AUDITING, role: ROLES.EXECUTOR, reason: REASONS.SUBMITTED, toAgent: 'qa1' }, env);

  const events = readEvents(locate('P', 'chain-1', env).dir).filter((e) => e.to);
  // Each handover must start where the previous one ended: no gaps, no forks.
  for (let i = 1; i < events.length; i++) {
    assert.equal(events[i].from, events[i - 1].to, `custody gap between event ${i - 1} and ${i}`);
  }
});

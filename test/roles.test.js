import test from 'node:test';
import assert from 'node:assert/strict';
import { as, capabilitiesFor, routesFor, explain, planMove, needsTargetAgent, CAPABILITY_NAMES } from '../src/roles.js';
import { STAGES, ROLES, REASONS } from '../src/paths.js';
import { TRANSITIONS } from '../src/transitions.js';

const AGENTS = { ALICE: 'alice', BOB: 'bob', QA: 'qa1', LEAD: 'lead1', BOSS: 'boss1' };

// --- the core property: illegal moves are ABSENT, not merely rejected ---

test('an executor simply has no accept() method — the capability is absent', () => {
  const exec = as(AGENTS.ALICE, ROLES.EXECUTOR, 'task-1');
  assert.equal(typeof exec.accept, 'undefined', 'accept must not exist on an Executor');
  assert.equal(typeof exec.reject, 'undefined');
  assert.equal(typeof exec.assign, 'undefined');
  assert.equal(typeof exec.start, 'function');
  assert.equal(typeof exec.submit, 'function');
});

test('a boss has no start() and no submit()', () => {
  const boss = as(AGENTS.BOSS, ROLES.BOSS, 'task-1');
  assert.equal(typeof boss.start, 'undefined');
  assert.equal(typeof boss.submit, 'undefined');
  assert.equal(typeof boss.accept, 'function');
  assert.equal(typeof boss.reject, 'function');
});

test('an auditor can pass and bounce, but never accept on the boss behalf', () => {
  const qa = as(AGENTS.QA, ROLES.AUDITOR, 'task-1');
  assert.equal(typeof qa.pass, 'function');
  assert.equal(typeof qa.bounce, 'function');
  assert.equal(typeof qa.accept, 'undefined');
  assert.equal(typeof qa.cancel, 'undefined', 'cancel belongs to Lead/Boss');
});

test('capabilities narrow once the current stage is known', () => {
  const lead = as(AGENTS.LEAD, ROLES.LEAD, 'task-1');
  assert.deepEqual(lead.capabilities(), ['assign', 'cancel', 'reaudit']);

  // From out/ a Lead can only cancel — assigning is an in/ move.
  const atOut = lead.at(STAGES.OUT);
  assert.deepEqual(atOut.capabilities(), ['cancel']);
  assert.equal(typeof atOut.assign, 'undefined');
  assert.equal(typeof atOut.reaudit, 'undefined');
});

test('re-binding to a stage leaves the original binding untouched', () => {
  const lead = as(AGENTS.LEAD, ROLES.LEAD, 'task-1');
  const atOut = lead.at(STAGES.OUT);
  assert.equal(typeof lead.assign, 'function', 'original binding must not be mutated');
  assert.notEqual(lead, atOut);
});

test('can() answers without throwing', () => {
  const exec = as(AGENTS.ALICE, ROLES.EXECUTOR, 't').at(STAGES.PENDING);
  assert.equal(exec.can('start'), true);
  assert.equal(exec.can('accept'), false);
});

// --- purity ---

test('as() is pure: same inputs give the same capability set, no side effects', () => {
  const a = as(AGENTS.ALICE, ROLES.EXECUTOR, 'task-9', { stage: STAGES.PENDING });
  const b = as(AGENTS.ALICE, ROLES.EXECUTOR, 'task-9', { stage: STAGES.PENDING });
  assert.deepEqual(a.capabilities(), b.capabilities());
  assert.deepEqual(a.start({}), b.start({}));
});

test('a plan is an inert frozen value, not an action', () => {
  const plan = as(AGENTS.ALICE, ROLES.EXECUTOR, 'task-1').at(STAGES.PROGRESS).submit({ to: AGENTS.QA });
  assert.equal(plan.reason, REASONS.SUBMITTED);
  assert.equal(plan.from, STAGES.PROGRESS);
  assert.equal(plan.to, STAGES.AUDITING);
  assert.equal(plan.toAgent, AGENTS.QA);
  assert.equal(plan.by, AGENTS.ALICE);
  assert.ok(Object.isFrozen(plan));
  assert.throws(() => { 'use strict'; plan.to = STAGES.OUT; });
});

test('the binding itself is frozen', () => {
  const exec = as(AGENTS.ALICE, ROLES.EXECUTOR, 'task-1');
  assert.ok(Object.isFrozen(exec));
});

// --- payload constraints travel with the capability ---

test('bounce() refuses to produce a plan without findings', () => {
  const qa = as(AGENTS.QA, ROLES.AUDITOR, 'task-1').at(STAGES.AUDITING);
  assert.throws(() => qa.bounce({ to: AGENTS.ALICE }), /requires notes/);
  const plan = qa.bounce({ to: AGENTS.ALICE, notes: 'missing null check' });
  assert.equal(plan.notes, 'missing null check');
});

test('reaudit() refuses without the unverified requirements list', () => {
  const lead = as(AGENTS.LEAD, ROLES.LEAD, 'task-1').at(STAGES.IN);
  assert.throws(() => lead.reaudit({ to: AGENTS.QA, notes: 'boss unhappy' }), /requires a non-empty requirements list/);
  const plan = lead.reaudit({ to: AGENTS.QA, notes: 'boss unhappy', requirements: ['p95 < 200ms'] });
  assert.deepEqual(plan.requirements, ['p95 < 200ms']);
});

test('start() needs no target: the task stays with its bound agent', () => {
  const exec = as(AGENTS.ALICE, ROLES.EXECUTOR, 'task-1').at(STAGES.PENDING);
  const plan = exec.start();
  assert.equal(plan.toAgent, AGENTS.ALICE);
  assert.equal(plan.to, STAGES.PROGRESS);
});

test('start() refuses to hand the task to a different agent', () => {
  const exec = as(AGENTS.ALICE, ROLES.EXECUTOR, 'task-1').at(STAGES.PENDING);
  assert.throws(() => exec.start({ to: AGENTS.BOB }), /must stay with alice/);
});

test('an agent-scoped destination demands a target agent', () => {
  const lead = as(AGENTS.LEAD, ROLES.LEAD, 'task-1').at(STAGES.IN);
  assert.throws(() => lead.assign({}), /requires a target agent/);
  assert.equal(lead.assign({ to: AGENTS.ALICE }).toAgent, AGENTS.ALICE);
});

test('a non-agent-scoped destination rejects a target agent', () => {
  const qa = as(AGENTS.QA, ROLES.AUDITOR, 'task-1').at(STAGES.AUDITING);
  assert.throws(() => qa.pass({ to: AGENTS.BOSS }), /takes no target agent/);
  assert.equal(qa.pass({}).to, STAGES.OUT);
});

test('a target agent name cannot smuggle a path separator', () => {
  const lead = as(AGENTS.LEAD, ROLES.LEAD, 'task-1').at(STAGES.IN);
  assert.throws(() => lead.assign({ to: '../../etc' }), /path separator/);
});

// --- the user's two lifecycle decisions, as capability constraints ---

test('the Boss has no route to the auditor: reject() always targets in/', () => {
  const boss = as(AGENTS.BOSS, ROLES.BOSS, 'task-1').at(STAGES.OUT);
  const plan = boss.reject({ notes: 'perf unproven' });
  assert.equal(plan.to, STAGES.IN, 'rejection must land with the Lead, never the Auditor');
  assert.notEqual(plan.to, STAGES.AUDITING);

  const toAuditing = TRANSITIONS.filter((t) => t.role === ROLES.BOSS && t.to === STAGES.AUDITING);
  assert.equal(toAuditing.length, 0, 'no Boss transition may target auditing/');
});

test('only the Lead can route work back into auditing, and only with requirements', () => {
  const owners = TRANSITIONS.filter((t) => t.to === STAGES.AUDITING);
  for (const t of owners) {
    assert.ok([ROLES.EXECUTOR, ROLES.LEAD].includes(t.role), `unexpected role into auditing: ${t.role}`);
    if (t.role === ROLES.LEAD) assert.equal(t.requiresRequirements, true);
  }
});

test('rework lands in pending so one inbox carries both assignment and bounce', () => {
  const qa = as(AGENTS.QA, ROLES.AUDITOR, 'task-1').at(STAGES.AUDITING);
  const bounce = qa.bounce({ to: AGENTS.ALICE, notes: 'fix it' });
  const lead = as(AGENTS.LEAD, ROLES.LEAD, 'task-1').at(STAGES.IN);
  const assign = lead.assign({ to: AGENTS.ALICE });

  assert.equal(bounce.to, STAGES.PENDING);
  assert.equal(assign.to, STAGES.PENDING);
  assert.notEqual(bounce.reason, assign.reason, 'the reason must distinguish them');
  assert.equal(assign.reason, REASONS.ASSIGNED);
  assert.equal(bounce.reason, REASONS.REWORK);
});

// --- introspection and errors ---

test('explain() names who owns a capability instead of a bare undefined', () => {
  assert.match(explain(ROLES.EXECUTOR, 'accept'), /belongs to Boss, not Executor/);
  assert.match(explain(ROLES.AUDITOR, 'assign'), /belongs to Lead, not Auditor/);
  assert.match(explain(ROLES.LEAD, 'assign', STAGES.OUT), /no such capability|only from/);
  assert.match(explain(ROLES.LEAD, 'nonsense'), /no such capability/);
});

test('an unknown role is rejected with the valid set', () => {
  assert.throws(() => as(AGENTS.ALICE, 'Intern', 't'), /unknown role: Intern/);
  assert.throws(() => as(AGENTS.ALICE, 'Intern', 't'), /Lead, Manager, Executor, Auditor, Boss/);
});

test('an unsafe agent name is rejected at binding time', () => {
  assert.throws(() => as('../evil', ROLES.EXECUTOR, 't'), /path separator/);
  assert.throws(() => as('', ROLES.EXECUTOR, 't'), /non-empty/);
});

test('every transition reason maps to exactly one capability name', () => {
  for (const t of TRANSITIONS) {
    assert.ok(CAPABILITY_NAMES[t.reason], `reason ${t.reason} has no capability name`);
  }
  const names = Object.values(CAPABILITY_NAMES);
  assert.equal(new Set(names).size, names.length, 'capability names must be unique');
});

test('every role in the table can be bound and exposes at least one capability', () => {
  for (const role of new Set(TRANSITIONS.map((t) => t.role))) {
    const bound = as('someagent', role, 'task-1');
    assert.ok(bound.capabilities().length > 0, `${role} has no capabilities`);
  }
});

test('routesFor narrows strictly as the stage is supplied', () => {
  const all = routesFor(ROLES.LEAD).length;
  const fromIn = routesFor(ROLES.LEAD, STAGES.IN).length;
  assert.ok(fromIn <= all);
  assert.ok(fromIn > 0);
});

test('capabilitiesFor is the same answer as a binding reports', () => {
  for (const role of Object.values(ROLES)) {
    const direct = capabilitiesFor(role, STAGES.IN);
    const viaBinding = as('a', role, 't', { stage: STAGES.IN }).capabilities();
    assert.deepEqual(viaBinding, direct, `mismatch for ${role}`);
  }
});

test('Manager owns requirements, not stage transitions', () => {
  // Manager moves no task between stages — that separation is deliberate —
  // but it is NOT a role that can do nothing: it owns acceptance criteria.
  assert.deepEqual(capabilitiesFor(ROLES.MANAGER).sort(), ['require', 'unrequire']);

  const lifecycleMoves = TRANSITIONS.filter((t) => t.role === ROLES.MANAGER);
  assert.deepEqual(lifecycleMoves, [], 'Manager must hold no lifecycle transition');
});

test('needsTargetAgent is true exactly for agent-scoped destinations', () => {
  // pending/progress/auditing are <stage>/<agent>/<task>; in/out/archived are flat.
  for (const t of TRANSITIONS) {
    const expected = [STAGES.PENDING, STAGES.PROGRESS, STAGES.AUDITING].includes(t.to);
    assert.equal(needsTargetAgent(t), expected, `transition ${t.id} -> ${t.to}`);
  }
});

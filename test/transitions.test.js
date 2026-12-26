import test from 'node:test';
import assert from 'node:assert/strict';
import { findTransition, assertMovePayload, TRANSITIONS } from '../src/transitions.js';
import { STAGES, ROLES, REASONS } from '../src/paths.js';

test('Lead assigns an unsorted task to an executor inbox', () => {
  const t = findTransition({ from: STAGES.IN, to: STAGES.PENDING, role: ROLES.LEAD, reason: REASONS.ASSIGNED });
  assert.equal(t.id, 1);
});

test('Executor starts work: pending -> progress', () => {
  const t = findTransition({ from: STAGES.PENDING, to: STAGES.PROGRESS, role: ROLES.EXECUTOR, reason: REASONS.STARTED });
  assert.equal(t.sameAgent, true);
});

test('Executor submits to audit, Auditor passes to out', () => {
  assert.equal(findTransition({ from: STAGES.PROGRESS, to: STAGES.AUDITING, role: ROLES.EXECUTOR, reason: REASONS.SUBMITTED }).id, 3);
  assert.equal(findTransition({ from: STAGES.AUDITING, to: STAGES.OUT, role: ROLES.AUDITOR, reason: REASONS.PASSED }).id, 4);
});

test('an Executor cannot push straight to out, bypassing audit', () => {
  assert.throws(
    () => findTransition({ from: STAGES.PROGRESS, to: STAGES.OUT, role: ROLES.EXECUTOR, reason: REASONS.PASSED }),
    /illegal move progress -> out/,
  );
});

test('an Executor cannot act as the Auditor on the audit step', () => {
  assert.throws(
    () => findTransition({ from: STAGES.AUDITING, to: STAGES.OUT, role: ROLES.EXECUTOR, reason: REASONS.PASSED }),
    /that route allows role=Auditor/,
  );
});

// --- the user's decision #2, encoded as a test ---

test('Boss rejection goes to the LEAD, never straight to the Auditor', () => {
  const t = findTransition({ from: STAGES.OUT, to: STAGES.IN, role: ROLES.BOSS, reason: REASONS.REJECTED });
  assert.equal(t.id, 7);
  assert.equal(t.requiresNotes, true);

  assert.throws(
    () => findTransition({ from: STAGES.OUT, to: STAGES.AUDITING, role: ROLES.BOSS, reason: REASONS.REJECTED }),
    /illegal move out -> auditing/,
    'Boss must not hand work back to the Auditor directly',
  );
});

test('Lead re-audit demands an explicit list of unverified requirements', () => {
  const t = findTransition({ from: STAGES.IN, to: STAGES.AUDITING, role: ROLES.LEAD, reason: REASONS.REAUDIT });
  assert.equal(t.requiresRequirements, true);

  assert.throws(() => assertMovePayload(t, { notes: 'boss unhappy' }), /requires a non-empty requirements list/);
  assert.throws(() => assertMovePayload(t, { notes: 'boss unhappy', requirements: [] }), /requires a non-empty requirements list/);
  assert.equal(assertMovePayload(t, { notes: 'boss unhappy', requirements: ['perf budget unchecked'] }), true);
});

test('Auditor rework bounce must carry findings', () => {
  const t = findTransition({ from: STAGES.AUDITING, to: STAGES.PENDING, role: ROLES.AUDITOR, reason: REASONS.REWORK });
  assert.equal(t.requiresNotes, true);
  assert.throws(() => assertMovePayload(t, {}), /requires notes/);
  assert.throws(() => assertMovePayload(t, { notes: '   ' }), /requires notes/);
  assert.equal(assertMovePayload(t, { notes: 'missing error handling' }), true);
});

test('Boss acceptance archives to done, with reasoning', () => {
  const t = findTransition({ from: STAGES.OUT, to: STAGES.ARCHIVED, role: ROLES.BOSS, reason: REASONS.ACCEPTED });
  assert.equal(t.outcome, 'done');
  assert.throws(() => assertMovePayload(t, {}), /requires notes/);
});

test('cancel is allowed from any stage, but only by Lead or Boss', () => {
  for (const from of [STAGES.IN, STAGES.PENDING, STAGES.PROGRESS, STAGES.AUDITING, STAGES.OUT]) {
    const t = findTransition({ from, to: STAGES.ARCHIVED, role: ROLES.LEAD, reason: REASONS.CANCELED });
    assert.equal(t.outcome, 'canceled');
  }
  assert.throws(
    () => findTransition({ from: STAGES.PROGRESS, to: STAGES.ARCHIVED, role: ROLES.EXECUTOR, reason: REASONS.CANCELED }),
    /that route allows role=/,
  );
});

test('an illegal route names the routes that do exist', () => {
  assert.throws(
    () => findTransition({ from: STAGES.PENDING, to: STAGES.OUT, role: ROLES.EXECUTOR, reason: REASONS.PASSED }),
    /the only routes are: progress/,
  );
});

test('every transition declaring requiresRequirements also requires notes', () => {
  // A requirements list without an explanation would be an incomplete bounce.
  for (const t of TRANSITIONS) {
    if (t.requiresRequirements) assert.equal(t.requiresNotes, true, `transition ${t.id}`);
  }
});

test('the full happy path chains end to end', () => {
  const chain = [
    [STAGES.IN, STAGES.PENDING, ROLES.LEAD, REASONS.ASSIGNED],
    [STAGES.PENDING, STAGES.PROGRESS, ROLES.EXECUTOR, REASONS.STARTED],
    [STAGES.PROGRESS, STAGES.AUDITING, ROLES.EXECUTOR, REASONS.SUBMITTED],
    [STAGES.AUDITING, STAGES.OUT, ROLES.AUDITOR, REASONS.PASSED],
    [STAGES.OUT, STAGES.ARCHIVED, ROLES.BOSS, REASONS.ACCEPTED],
  ];
  for (const [from, to, role, reason] of chain) {
    assert.ok(findTransition({ from, to, role, reason }), `${from}->${to}`);
  }
});

test('the rejection loop chains: out -> in -> auditing -> out', () => {
  const loop = [
    [STAGES.OUT, STAGES.IN, ROLES.BOSS, REASONS.REJECTED],
    [STAGES.IN, STAGES.AUDITING, ROLES.LEAD, REASONS.REAUDIT],
    [STAGES.AUDITING, STAGES.OUT, ROLES.AUDITOR, REASONS.PASSED],
  ];
  for (const [from, to, role, reason] of loop) {
    assert.ok(findTransition({ from, to, role, reason }), `${from}->${to}`);
  }
});

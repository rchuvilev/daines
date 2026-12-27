/**
 * End-to-end walkthrough: does the bus actually hold together as a system?
 * Exercises every role, the Boss rejection loop, crash recovery, and
 * accumulating context — as an outside user would, via the public API.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createTask, move, locate, list, inspect, findAbandoned, reclaim, readEvents } from '../src/bus.js';
import { claim, currentOwner } from '../src/ownership.js';
import { openWork, addResult, closeWork, readContext, contextBrief } from '../src/context.js';
import { decompose, rollup, readySubtasks, isBlocked } from '../src/orchestration.js';
import { as } from '../src/roles.js';
import { STAGES, ROLES, REASONS } from '../src/paths.js';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'daines-e2e-'));
const env = { DAINES_HOME: home, DAINES_LEASE_MS: '60000' };
const P = 'Website';
let failures = 0;
const ok = (label, cond) => {
  if (!cond) failures++;
  console.log(`${cond ? '  OK ' : '  FAIL'}  ${label}`);
};

console.log('\n1. Lead creates an epic and decomposes it');
createTask(P, { id: 'epic', title: 'Launch landing page', context: { 'brief.md': 'ship by friday' } }, env);
decompose(P, 'epic', [
  { id: 'copy', title: 'Write copy' },
  { id: 'build', title: 'Build page', dependsOn: ['copy'] },
], { by: 'lead1', inheritContext: true }, env);
ok('two subtasks created', list(P, STAGES.IN, null, env).length === 3);
ok('build is blocked by copy', isBlocked(P, 'build', env) === true);
ok('only copy is ready', readySubtasks(P, 'epic', env).map(s => s.taskId).join() === 'copy');
ok('subtask inherited the brief', readContext(locate(P, 'copy', env).dir).original.includes('brief.md'));

console.log('\n2. Lead assigns; executor claims exclusively');
move(P, 'copy', { to: STAGES.PENDING, role: ROLES.LEAD, reason: REASONS.ASSIGNED, toAgent: 'writer' }, env);
const h = claim(P, 'copy', 'writer', env);
ok('writer owns the task', currentOwner(P, 'copy', env) === 'writer');
let stolen = false;
try { claim(P, 'copy', 'intruder', env); stolen = true; } catch {}
ok('a second agent cannot claim it', stolen === false);

console.log('\n3. Executor works, appends results, submits');
const w1 = openWork(h.dir, { role: ROLES.EXECUTOR, agentId: 'writer', project: P, taskId: 'copy', env, summary: 'draft v1' });
addResult(w1.dir, 'copy.md', '# Headline\nBuy our thing.');
closeWork(w1.dir);
move(P, 'copy', { to: STAGES.AUDITING, role: ROLES.EXECUTOR, reason: REASONS.SUBMITTED, toAgent: 'qa' }, env);
ok('auditor sees the executor output', readContext(locate(P, 'copy', env).dir).contributions.length === 1);

console.log('\n4. Auditor bounces it back with findings');
const aDir = locate(P, 'copy', env).dir;
const w2 = openWork(aDir, { role: ROLES.AUDITOR, agentId: 'qa', project: P, taskId: 'copy', env, summary: 'too vague' });
addResult(w2.dir, 'findings.md', 'Headline says nothing concrete.');
closeWork(w2.dir, { outcome: 'rejected' });
move(P, 'copy', { to: STAGES.PENDING, role: ROLES.AUDITOR, reason: REASONS.REWORK, toAgent: 'writer', notes: 'headline too vague' }, env);
const bounced = inspect(P, 'copy', env);
ok('rework reason is distinguishable from assigned', bounced.reason === 'rework');
ok('findings travelled with it', bounced.notes.includes('vague'));
ok('both contributions retained', readContext(bounced.events ? locate(P,'copy',env).dir : '').contributions.length === 2);

console.log('\n5. Executor crashes mid-work; Lead reclaims');
claim(P, 'copy', 'writer', env);
const abandoned = findAbandoned(P, Date.now() + 120000, env);
ok('lease detected as abandoned', abandoned.length === 1);
reclaim(P, 'copy', { toAgent: 'writer2', notes: 'writer crashed', now: Date.now() + 120000 }, env);
ok('task handed to a new agent', currentOwner(P, 'copy', env) === 'writer2');

console.log('\n6. Second pass through to the Boss');
const h2 = claim(P, 'copy', 'writer2', env);
const w3 = openWork(h2.dir, { role: ROLES.EXECUTOR, agentId: 'writer2', project: P, taskId: 'copy', env, summary: 'draft v2' });
addResult(w3.dir, 'copy.md', '# Ship in 5 minutes\nConcrete promise.');
closeWork(w3.dir);
move(P, 'copy', { to: STAGES.AUDITING, role: ROLES.EXECUTOR, reason: REASONS.SUBMITTED, toAgent: 'qa' }, env);
move(P, 'copy', { to: STAGES.OUT, role: ROLES.AUDITOR, reason: REASONS.PASSED }, env);

console.log('\n7. Boss rejects -> Lead -> Auditor (never straight back)');
let shortcut = false;
try { move(P, 'copy', { to: STAGES.AUDITING, role: ROLES.BOSS, reason: REASONS.REJECTED, toAgent: 'qa', notes: 'no' }, env); shortcut = true; } catch {}
ok('boss cannot bounce to the auditor', shortcut === false);
move(P, 'copy', { to: STAGES.IN, role: ROLES.BOSS, reason: REASONS.REJECTED, notes: 'brand voice unchecked' }, env);
let noReqs = false;
try { move(P, 'copy', { to: STAGES.AUDITING, role: ROLES.LEAD, reason: REASONS.REAUDIT, toAgent: 'qa', notes: 'redo' }, env); noReqs = true; } catch {}
ok('lead must name the unverified requirements', noReqs === false);
move(P, 'copy', { to: STAGES.AUDITING, role: ROLES.LEAD, reason: REASONS.REAUDIT, toAgent: 'qa', notes: 'boss rejected', requirements: ['brand voice checked against guide'] }, env);
ok('requirements recorded', inspect(P, 'copy', env).requirements.length === 1);

console.log('\n8. Accepted; dependent subtask unblocks');
move(P, 'copy', { to: STAGES.OUT, role: ROLES.AUDITOR, reason: REASONS.PASSED }, env);
move(P, 'copy', { to: STAGES.ARCHIVED, role: ROLES.BOSS, reason: REASONS.ACCEPTED, notes: 'approved' }, env);
ok('copy is archived done', locate(P, 'copy', env).outcome === 'done');
ok('build is now unblocked', isBlocked(P, 'build', env) === false);

console.log('\n9. Audit trail');
const archived = locate(P, 'copy', env);
const chain = readEvents(archived.dir).map(e => e.type);
console.log('   ' + chain.join(' -> '));
const ctx = readContext(archived.dir);
ok('every contribution preserved', ctx.contributions.length === 3);
console.log('\n   context brief:');
console.log(contextBrief(archived.dir).split('\n').map(l => '     ' + l).join('\n'));

console.log('\n10. Roles as constraints');
const exec = as('writer', ROLES.EXECUTOR, 'copy');
ok('executor has no accept()', exec.accept === undefined);
ok('executor can submit', typeof exec.at(STAGES.PROGRESS).submit === 'function');

fs.rmSync(home, { recursive: true, force: true });

// Exit non-zero on failure: printing FAIL while exiting 0 means CI, and any
// other automation, reads a broken walkthrough as a passing one.
if (failures > 0) {
  console.error(`\n${failures} check(s) FAILED`);
  process.exit(1);
}
console.log('\nDone.');

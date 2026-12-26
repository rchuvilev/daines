import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  stamp, workFolderName, parseWorkFolder, openWork, addResult, closeWork,
  readContext, contextBrief, recordWork, WORK_DIR,
} from '../src/context.js';
import { createTask, move, locate, readEvents } from '../src/bus.js';
import { STAGES, ROLES, REASONS } from '../src/paths.js';

function freshEnv() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'daines-ctx-'));
  return { DAINES_HOME: home, _cleanup: () => fs.rmSync(home, { recursive: true, force: true }) };
}

test('the folder name is <timestamp>_<role>_<agentId>', () => {
  const at = new Date('2026-12-26T19:54:33.419Z');
  assert.equal(workFolderName({ role: ROLES.EXECUTOR, agentId: 'alice', at }), '20261226T195433419_Executor_alice');
});

test('timestamps sort chronologically as plain strings', () => {
  const a = stamp(new Date('2026-12-26T19:54:33.419Z'));
  const b = stamp(new Date('2026-12-26T19:54:33.420Z'));
  const c = stamp(new Date('2026-12-27T00:00:00.000Z'));
  assert.ok(a < b && b < c, 'lexicographic order must equal chronological order');
  assert.deepEqual([c, a, b].sort(), [a, b, c]);
});

test('a work folder name round-trips through the parser', () => {
  const at = new Date('2026-12-26T19:54:33.419Z');
  const name = workFolderName({ role: ROLES.AUDITOR, agentId: 'qa1', at });
  const parsed = parseWorkFolder(name);
  assert.equal(parsed.role, ROLES.AUDITOR);
  assert.equal(parsed.agentId, 'qa1');
  assert.equal(parsed.at, '2026-12-26T19:54:33.419Z');
});

test('an unknown role or unsafe agent id is refused at naming time', () => {
  assert.throws(() => workFolderName({ role: 'Intern', agentId: 'x' }), /unknown role/);
  assert.throws(() => workFolderName({ role: ROLES.EXECUTOR, agentId: '../escape' }), /path separator/);
  // `_` is the field separator, so it must not appear inside the agent id.
  assert.throws(() => workFolderName({ role: ROLES.EXECUTOR, agentId: 'a_b' }), /must not contain/);
});

test('an agent appends a work folder carrying its result files', (t) => {
  const env = freshEnv(); t.after(env._cleanup);
  const { dir } = createTask('P', { title: 'Build' }, env);

  const { dir: work, name } = openWork(dir, { role: ROLES.EXECUTOR, agentId: 'alice', summary: 'implemented parser' });
  addResult(work, 'parser.js', 'export const parse = () => {};');
  addResult(work, 'notes.md', '# how it works');
  closeWork(work, { outcome: 'completed' });

  assert.match(name, /^\d{8}T\d{9}_Executor_alice$/);
  const manifest = JSON.parse(fs.readFileSync(path.join(work, 'work.json'), 'utf8'));
  assert.deepEqual(manifest.files.sort(), ['notes.md', 'parser.js']);
  assert.equal(manifest.outcome, 'completed');
  assert.ok(manifest.finishedAt);
});

test('context accumulates: a later agent sees every earlier contribution', (t) => {
  const env = freshEnv(); t.after(env._cleanup);
  const { dir } = createTask('P', { title: 'Chain', context: { 'spec.md': '# spec' } }, env);

  const w1 = openWork(dir, { role: ROLES.EXECUTOR, agentId: 'alice', at: new Date('2026-01-01T10:00:00Z'), summary: 'code' });
  addResult(w1.dir, 'impl.js', 'code');
  closeWork(w1.dir);

  const w2 = openWork(dir, { role: ROLES.AUDITOR, agentId: 'qa1', at: new Date('2026-01-01T11:00:00Z'), summary: 'reviewed' });
  addResult(w2.dir, 'report.md', 'looks fine');
  closeWork(w2.dir);

  const ctx = readContext(dir);
  assert.deepEqual(ctx.original, ['spec.md'], 'the original context must remain available');
  assert.equal(ctx.contributions.length, 2);
  assert.equal(ctx.contributions[0].role, ROLES.EXECUTOR);
  assert.equal(ctx.contributions[1].role, ROLES.AUDITOR);
  assert.equal(ctx.latest.agentId, 'qa1');
  assert.deepEqual(ctx.contributions[0].files, ['impl.js']);
});

test('contributions are returned in chronological order regardless of creation order', (t) => {
  const env = freshEnv(); t.after(env._cleanup);
  const { dir } = createTask('P', { title: 'Order' }, env);

  // Create the LATER timestamp first — ordering must come from the name.
  const late = openWork(dir, { role: ROLES.AUDITOR, agentId: 'qa1', at: new Date('2026-05-05T12:00:00Z') });
  closeWork(late.dir);
  const early = openWork(dir, { role: ROLES.EXECUTOR, agentId: 'alice', at: new Date('2026-01-01T09:00:00Z') });
  closeWork(early.dir);

  const roles = readContext(dir).contributions.map((c) => c.role);
  assert.deepEqual(roles, [ROLES.EXECUTOR, ROLES.AUDITOR]);
});

test('a same-millisecond collision does not merge two agents results', (t) => {
  const env = freshEnv(); t.after(env._cleanup);
  const { dir } = createTask('P', { title: 'Collide' }, env);
  const at = new Date('2026-03-03T03:03:03.333Z');

  const a = openWork(dir, { role: ROLES.EXECUTOR, agentId: 'alice', at });
  addResult(a.dir, 'a.txt', 'from first');
  const b = openWork(dir, { role: ROLES.EXECUTOR, agentId: 'alice', at });
  addResult(b.dir, 'b.txt', 'from second');

  assert.notEqual(a.name, b.name, 'identical stamps must not share a folder');
  assert.equal(fs.readFileSync(path.join(a.dir, 'a.txt'), 'utf8'), 'from first');
  assert.equal(fs.readFileSync(path.join(b.dir, 'b.txt'), 'utf8'), 'from second');
  assert.equal(readContext(dir).contributions.length, 2);
});

test('work survives every lifecycle move — context travels with the task', (t) => {
  const env = freshEnv(); t.after(env._cleanup);
  const { taskId, dir } = createTask('P', { title: 'Travel', context: { 'brief.md': 'do it' } }, env);

  move('P', taskId, { to: STAGES.PENDING, role: ROLES.LEAD, reason: REASONS.ASSIGNED, toAgent: 'alice' }, env);
  let at = locate('P', taskId, env);
  const w1 = openWork(at.dir, { role: ROLES.EXECUTOR, agentId: 'alice', summary: 'first pass' });
  addResult(w1.dir, 'impl.js', 'v1');
  closeWork(w1.dir);

  move('P', taskId, { to: STAGES.PROGRESS, role: ROLES.EXECUTOR, reason: REASONS.STARTED, toAgent: 'alice' }, env);
  move('P', taskId, { to: STAGES.AUDITING, role: ROLES.EXECUTOR, reason: REASONS.SUBMITTED, toAgent: 'qa1' }, env);

  at = locate('P', taskId, env);
  const auditorView = readContext(at.dir);
  assert.deepEqual(auditorView.original, ['brief.md']);
  assert.equal(auditorView.contributions.length, 1, 'the auditor must receive the executor output');
  assert.equal(fs.readFileSync(path.join(auditorView.contributions[0].dir, 'impl.js'), 'utf8'), 'v1');

  const w2 = openWork(at.dir, { role: ROLES.AUDITOR, agentId: 'qa1', summary: 'found a gap' });
  addResult(w2.dir, 'findings.md', 'missing tests');
  closeWork(w2.dir, { outcome: 'rejected' });

  move('P', taskId, { to: STAGES.PENDING, role: ROLES.AUDITOR, reason: REASONS.REWORK, toAgent: 'alice', notes: 'missing tests' }, env);
  const backToExec = readContext(locate('P', taskId, env).dir);
  assert.equal(backToExec.contributions.length, 2, 'the executor gets its own work plus the audit findings');
  assert.equal(backToExec.latest.manifest.outcome, 'rejected');
});

test('a rework round trip keeps both attempts, newest last', (t) => {
  const env = freshEnv(); t.after(env._cleanup);
  const { taskId, dir } = createTask('P', { title: 'Two passes' }, env);

  const first = openWork(dir, { role: ROLES.EXECUTOR, agentId: 'alice', at: new Date('2026-01-01T10:00:00Z') });
  addResult(first.dir, 'impl.js', 'v1');
  closeWork(first.dir);
  const second = openWork(dir, { role: ROLES.EXECUTOR, agentId: 'alice', at: new Date('2026-01-02T10:00:00Z') });
  addResult(second.dir, 'impl.js', 'v2');
  closeWork(second.dir);

  const ctx = readContext(dir);
  assert.equal(ctx.contributions.length, 2, 'the first attempt must not be overwritten');
  assert.equal(fs.readFileSync(path.join(ctx.contributions[0].dir, 'impl.js'), 'utf8'), 'v1');
  assert.equal(fs.readFileSync(path.join(ctx.latest.dir, 'impl.js'), 'utf8'), 'v2');
});

test('the brief lists contributions in order with roles and files', (t) => {
  const env = freshEnv(); t.after(env._cleanup);
  const { dir } = createTask('P', { title: 'Brief', context: { 'spec.md': 'x' } }, env);
  const w = openWork(dir, { role: ROLES.EXECUTOR, agentId: 'alice', at: new Date('2026-02-02T08:00:00Z'), summary: 'did the thing' });
  addResult(w.dir, 'out.txt', 'result');
  closeWork(w.dir, { outcome: 'completed' });

  const brief = contextBrief(dir);
  assert.match(brief, /original context: spec\.md/);
  assert.match(brief, /Executor\/alice/);
  assert.match(brief, /out\.txt/);
  assert.match(brief, /did the thing/);
  assert.match(brief, /\[completed\]/);
});

test('a contribution is also recorded in the immutable journal', (t) => {
  const env = freshEnv(); t.after(env._cleanup);
  const { dir } = createTask('P', { title: 'Journal' }, env);
  const w = openWork(dir, { role: ROLES.EXECUTOR, agentId: 'alice' });
  addResult(w.dir, 'r.txt', 'done');
  closeWork(w.dir);
  recordWork(dir, { role: ROLES.EXECUTOR, agentId: 'alice', workName: w.name, summary: 'done', files: ['r.txt'] });

  const ev = readEvents(dir).at(-1);
  assert.equal(ev.type, 'work');
  assert.equal(ev.by, 'alice');
  assert.equal(ev.work, w.name);
  assert.deepEqual(ev.files, ['r.txt']);
});

test('a result filename cannot escape the work folder', (t) => {
  const env = freshEnv(); t.after(env._cleanup);
  const { dir } = createTask('P', { title: 'Escape' }, env);
  const w = openWork(dir, { role: ROLES.EXECUTOR, agentId: 'alice' });
  assert.throws(() => addResult(w.dir, '../../pwned.txt', 'x'), /path separator/);
});

test('an empty task yields an empty, well-formed context', (t) => {
  const env = freshEnv(); t.after(env._cleanup);
  const { dir } = createTask('P', { title: 'Empty' }, env);
  const ctx = readContext(dir);
  assert.deepEqual(ctx.contributions, []);
  assert.equal(ctx.latest, null);
  assert.equal(contextBrief(dir), '');
});

test('a reader never observes a half-written contribution', (t) => {
  const env = freshEnv(); t.after(env._cleanup);
  const { dir } = createTask('P', { title: 'Atomic' }, env);
  const w = openWork(dir, { role: ROLES.EXECUTOR, agentId: 'alice' });
  // Staging dirs are hidden and must never surface as contributions.
  const stray = fs.readdirSync(dir).filter((f) => f.startsWith('.work-staging'));
  assert.deepEqual(stray, [], 'staging must be renamed away, not left behind');
  assert.equal(readContext(dir).contributions.length, 1);
  assert.ok(fs.existsSync(path.join(w.dir, 'work.json')), 'manifest exists the moment the folder appears');
});

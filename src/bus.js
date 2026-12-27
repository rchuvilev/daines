import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  STAGES, ROLES, REASONS, AGENT_SCOPED,
  projectDir, stageDir, taskDir, archiveDir, assertSafeSegment,
} from './paths.js';
import { findTransition, assertMovePayload } from './transitions.js';

const EVENTS_DIR = 'events';
const TASK_FILE = 'task.json';
const CONTEXT_DIR = 'context';
const RESULT_DIR = 'result';
const LEASE_FILE = 'lease.json';

/** Milliseconds after which an unrefreshed claim is considered abandoned. */
export const DEFAULT_LEASE_MS = 5 * 60 * 1000;

function nowIso() { return new Date().toISOString(); }

export function newTaskId(title = '', rand = crypto.randomBytes) {
  const slug = String(title).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 32);
  const stamp = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14);
  const suffix = rand(3).toString('hex');
  return slug ? `${stamp}-${slug}-${suffix}` : `${stamp}-${suffix}`;
}

/** Write JSON atomically: temp file in the same dir, then rename. */
function writeJsonAtomic(file, data) {
  const tmp = path.join(path.dirname(file), `.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`);
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, file);
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

export function initProject(project, env = process.env) {
  const base = projectDir(project, env);
  const dirs = [
    path.join(base, STAGES.IN),
    path.join(base, STAGES.PENDING),
    path.join(base, STAGES.PROGRESS),
    path.join(base, STAGES.AUDITING),
    path.join(base, STAGES.OUT),
    archiveDir(project, 'done', env),
    archiveDir(project, 'canceled', env),
  ];
  for (const d of dirs) fs.mkdirSync(d, { recursive: true });
  return base;
}

/** Append an immutable event. Sequence comes from the existing file count. */
export function appendEvent(dir, event) {
  const evDir = path.join(dir, EVENTS_DIR);
  fs.mkdirSync(evDir, { recursive: true });
  const existing = fs.readdirSync(evDir).filter((f) => f.endsWith('.json'));
  const seq = existing.length + 1;
  const name = `${String(seq).padStart(4, '0')}-${event.type}.json`;
  // `wx` => two writers never silently overwrite the same sequence number.
  const file = path.join(evDir, name);
  const body = JSON.stringify({ seq, at: nowIso(), ...event }, null, 2);
  try {
    fs.writeFileSync(file, body, { flag: 'wx' });
  } catch (e) {
    if (e.code === 'EEXIST') {
      const alt = `${String(seq).padStart(4, '0')}-${event.type}-${crypto.randomBytes(2).toString('hex')}.json`;
      fs.writeFileSync(path.join(evDir, alt), body, { flag: 'wx' });
    } else throw e;
  }
  return seq;
}

export function readEvents(dir) {
  const evDir = path.join(dir, EVENTS_DIR);
  if (!fs.existsSync(evDir)) return [];
  return fs.readdirSync(evDir)
    .filter((f) => f.endsWith('.json'))
    .sort()
    .map((f) => readJson(path.join(evDir, f)));
}

/**
 * Create a task in `in/`. Built in a temp dir then renamed into place, so a
 * reader never sees a half-built task.
 */
export function createTask(project, { id, title, description = '', createdBy = ROLES.LEAD, context = {}, acceptance = [] }, env = process.env) {
  initProject(project, env);
  const taskId = id ? assertSafeSegment(id, 'taskId') : newTaskId(title);
  const target = taskDir(project, STAGES.IN, taskId, null, env);
  const staging = path.join(projectDir(project, env), `.staging-${taskId}-${crypto.randomBytes(4).toString('hex')}`);

  fs.mkdirSync(path.join(staging, CONTEXT_DIR), { recursive: true });
  fs.mkdirSync(path.join(staging, RESULT_DIR), { recursive: true });
  writeJsonAtomic(path.join(staging, TASK_FILE), {
    id: taskId, title, description, createdBy, acceptance, createdAt: nowIso(),
  });
  for (const [name, content] of Object.entries(context)) {
    assertSafeSegment(name, 'context file');
    fs.writeFileSync(path.join(staging, CONTEXT_DIR, name), content);
  }
  appendEvent(staging, { type: 'created', by: createdBy, reason: 'created', title });

  try {
    fs.renameSync(staging, target);
  } catch (e) {
    fs.rmSync(staging, { recursive: true, force: true });
    if (e.code === 'ENOTEMPTY' || e.code === 'EEXIST') {
      throw new Error(`task already exists: ${taskId}`);
    }
    throw e;
  }
  return { taskId, dir: target };
}

/** Locate a task across all stages. Returns null if absent. */
export function locate(project, taskId, env = process.env) {
  assertSafeSegment(taskId, 'taskId');
  const base = projectDir(project, env);

  for (const stage of [STAGES.IN, STAGES.OUT]) {
    const d = path.join(base, stage, taskId);
    if (fs.existsSync(d)) return { stage, agent: null, dir: d };
  }
  for (const stage of AGENT_SCOPED) {
    const stageRoot = path.join(base, stage);
    if (!fs.existsSync(stageRoot)) continue;
    for (const agent of fs.readdirSync(stageRoot)) {
      const d = path.join(stageRoot, agent, taskId);
      if (fs.existsSync(d)) return { stage, agent, dir: d };
    }
  }
  for (const outcome of ['done', 'canceled']) {
    const d = path.join(archiveDir(project, outcome, env), taskId);
    if (fs.existsSync(d)) return { stage: STAGES.ARCHIVED, agent: null, outcome, dir: d };
  }
  return null;
}

/** Every place a task currently exists — used to assert the single-home rule. */
export function locateAll(project, taskId, env = process.env) {
  const base = projectDir(project, env);
  const found = [];
  for (const stage of [STAGES.IN, STAGES.OUT]) {
    const d = path.join(base, stage, taskId);
    if (fs.existsSync(d)) found.push({ stage, agent: null, dir: d });
  }
  for (const stage of AGENT_SCOPED) {
    const stageRoot = path.join(base, stage);
    if (!fs.existsSync(stageRoot)) continue;
    for (const agent of fs.readdirSync(stageRoot)) {
      const d = path.join(stageRoot, agent, taskId);
      if (fs.existsSync(d)) found.push({ stage, agent, dir: d });
    }
  }
  for (const outcome of ['done', 'canceled']) {
    const d = path.join(archiveDir(project, outcome, env), taskId);
    if (fs.existsSync(d)) found.push({ stage: STAGES.ARCHIVED, agent: null, outcome, dir: d });
  }
  return found;
}

function destinationFor(project, rule, { toAgent, outcome }, taskId, env) {
  if (rule.to === STAGES.ARCHIVED) {
    return path.join(archiveDir(project, rule.outcome ?? outcome, env), taskId);
  }
  if (AGENT_SCOPED.includes(rule.to)) {
    if (!toAgent) throw new TypeError(`moving to "${rule.to}" requires toAgent`);
    return taskDir(project, rule.to, taskId, toAgent, env);
  }
  return taskDir(project, rule.to, taskId, null, env);
}

/**
 * Move a task to its next lifecycle stage.
 *
 * The directory rename IS the claim: it is atomic, so exactly one caller can
 * win a contested move. Everyone else gets ENOENT and loses cleanly.
 */
export function move(project, taskId, { to, role, reason, by, toAgent = null, notes = '', requirements = [], outcome = null }, env = process.env) {
  assertSafeSegment(taskId, 'taskId');
  const current = locate(project, taskId, env);
  if (!current) throw new Error(`task not found: ${taskId}`);

  const rule = findTransition({ from: current.stage, to, role, reason });
  assertMovePayload(rule, { notes, requirements });

  if (rule.sameAgent && current.agent && toAgent && current.agent !== toAgent) {
    throw new Error(
      `transition ${rule.id} must stay with the same agent: task is held by ${current.agent}, not ${toAgent}`,
    );
  }

  const dest = destinationFor(project, rule, { toAgent, outcome }, taskId, env);
  fs.mkdirSync(path.dirname(dest), { recursive: true });

  try {
    fs.renameSync(current.dir, dest);
  } catch (e) {
    if (e.code === 'ENOENT') throw new Error(`lost race for task ${taskId}: another agent moved it first`);
    if (e.code === 'ENOTEMPTY' || e.code === 'EEXIST') throw new Error(`destination already occupied for task ${taskId}`);
    throw e;
  }

  appendEvent(dest, {
    type: reason, by: by ?? role, role,
    from: current.stage, fromAgent: current.agent ?? null,
    to: rule.to, toAgent: toAgent ?? null,
    notes: notes || undefined,
    requirements: requirements.length ? requirements : undefined,
  });

  // Forward `env` so a caller-supplied DAINES_LEASE_MS actually applies;
  // reading process.env here silently ignored per-bus lease settings.
  if (rule.to === STAGES.PROGRESS) writeLease(dest, toAgent ?? by ?? role, env);
  else clearLease(dest);

  return { taskId, from: current.stage, to: rule.to, dir: dest, transition: rule.id };
}

// --- leases: an agent that dies must not hold a task forever ---

export function writeLease(dir, agent, env = process.env) {
  const ttl = Number(env.DAINES_LEASE_MS ?? DEFAULT_LEASE_MS);
  writeJsonAtomic(path.join(dir, LEASE_FILE), {
    agent, pid: process.pid, heartbeatAt: nowIso(), ttlMs: ttl,
  });
}

export function clearLease(dir) {
  try { fs.unlinkSync(path.join(dir, LEASE_FILE)); } catch (e) { if (e.code !== 'ENOENT') throw e; }
}

export function heartbeat(project, taskId, env = process.env) {
  const found = locate(project, taskId, env);
  if (!found) throw new Error(`task not found: ${taskId}`);
  const file = path.join(found.dir, LEASE_FILE);
  if (!fs.existsSync(file)) throw new Error(`task ${taskId} holds no lease (stage ${found.stage})`);
  const lease = readJson(file);
  writeJsonAtomic(file, { ...lease, heartbeatAt: nowIso() });
  return lease;
}

export function leaseState(dir, now = Date.now()) {
  const file = path.join(dir, LEASE_FILE);
  if (!fs.existsSync(file)) return { held: false, expired: false };
  const lease = readJson(file);
  const age = now - Date.parse(lease.heartbeatAt);
  return { held: true, expired: age > lease.ttlMs, ageMs: age, agent: lease.agent, ttlMs: lease.ttlMs };
}

/** Tasks in progress/ whose lease has lapsed — candidates for reclaim. */
export function findAbandoned(project, now = Date.now(), env = process.env) {
  const root = path.join(projectDir(project, env), STAGES.PROGRESS);
  if (!fs.existsSync(root)) return [];
  const out = [];
  for (const agent of fs.readdirSync(root)) {
    const agentDir = path.join(root, agent);
    if (!fs.statSync(agentDir).isDirectory()) continue;
    for (const taskId of fs.readdirSync(agentDir)) {
      const dir = path.join(agentDir, taskId);
      const state = leaseState(dir, now);
      if (state.held && state.expired) out.push({ taskId, agent, dir, ageMs: state.ageMs, ttlMs: state.ttlMs });
    }
  }
  return out;
}

/**
 * Return an abandoned task to an inbox for reassignment.
 * Bypasses the normal table deliberately — this is recovery, and it records
 * why, so the history shows the task was reclaimed rather than completed.
 */
/**
 * @param {string} project
 * @param {string} taskId
 * @param {{by?: string, toAgent?: string|null, notes?: string, now?: number}} [options]
 * @param {NodeJS.ProcessEnv} [env]
 */
export function reclaim(project, taskId, { by = ROLES.LEAD, toAgent = null, notes = 'lease expired', now = Date.now() } = {}, env = process.env) {
  const found = locate(project, taskId, env);
  if (!found) throw new Error(`task not found: ${taskId}`);
  if (found.stage !== STAGES.PROGRESS) throw new Error(`only progress/ tasks can be reclaimed; ${taskId} is in ${found.stage}`);
  // `now` is injectable so expiry is testable without sleeping through a TTL.
  const state = leaseState(found.dir, now);
  if (!state.expired) throw new Error(`lease for ${taskId} is still live (age ${state.ageMs}ms of ${state.ttlMs}ms)`);

  const target = toAgent ?? found.agent;
  const dest = taskDir(project, STAGES.PENDING, taskId, target, env);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.renameSync(found.dir, dest);
  clearLease(dest);
  appendEvent(dest, {
    type: 'reclaimed', by, role: ROLES.LEAD,
    from: STAGES.PROGRESS, fromAgent: found.agent,
    to: STAGES.PENDING, toAgent: target,
    notes, previousAgent: found.agent,
  });
  return { taskId, dir: dest, previousAgent: found.agent, newAgent: target };
}

/** List a stage; for agent-scoped stages, optionally filter by agent. */
export function list(project, stage, agent = null, env = process.env) {
  const base = projectDir(project, env);
  const out = [];
  if (stage === STAGES.ARCHIVED) {
    for (const outcome of ['done', 'canceled']) {
      const d = archiveDir(project, outcome, env);
      if (!fs.existsSync(d)) continue;
      for (const id of fs.readdirSync(d)) out.push({ taskId: id, stage, outcome, agent: null, dir: path.join(d, id) });
    }
    return out;
  }
  if (AGENT_SCOPED.includes(stage)) {
    const root = path.join(base, stage);
    if (!fs.existsSync(root)) return out;
    for (const a of fs.readdirSync(root)) {
      if (agent && a !== agent) continue;
      const ad = path.join(root, a);
      if (!fs.statSync(ad).isDirectory()) continue;
      for (const id of fs.readdirSync(ad)) out.push({ taskId: id, stage, agent: a, dir: path.join(ad, id) });
    }
    return out;
  }
  const d = path.join(base, stage);
  if (!fs.existsSync(d)) return out;
  for (const id of fs.readdirSync(d)) {
    if (id.startsWith('.')) continue;
    out.push({ taskId: id, stage, agent: null, dir: path.join(d, id) });
  }
  return out;
}

/**
 * Why is this task here? Reads the journal, which is the source of truth when
 * the directory and the history disagree.
 */
export function inspect(project, taskId, env = process.env) {
  const found = locate(project, taskId, env);
  if (!found) throw new Error(`task not found: ${taskId}`);
  const events = readEvents(found.dir);
  const last = events[events.length - 1] ?? null;
  const taskFile = path.join(found.dir, TASK_FILE);
  return {
    taskId,
    stage: found.stage,
    agent: found.agent,
    outcome: found.outcome ?? null,
    reason: last?.type ?? null,
    notes: last?.notes ?? null,
    requirements: last?.requirements ?? null,
    task: fs.existsSync(taskFile) ? readJson(taskFile) : null,
    lease: leaseState(found.dir),
    events,
  };
}

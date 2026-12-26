/**
 * Exclusive ownership.
 *
 * The guarantee: a task is processed and enriched by AT MOST ONE agent at a
 * time. It rests on one measured property of the filesystem — renaming a
 * directory is atomic, so when several processes race to move the same task
 * out of an inbox, exactly one succeeds and the rest get ENOENT.
 *
 * Ownership is therefore not a flag anyone could forget to check: it is the
 * task's location. `progress/<agent>/<TaskId>` IS the lock.
 */
import fs from 'node:fs';
import path from 'node:path';
import { STAGES, ROLES, REASONS, AGENT_SCOPED, taskDir, assertSafeSegment } from './paths.js';
import { locate, appendEvent, writeLease, clearLease } from './bus.js';
import { registerOwnershipChecker } from './context.js';

export class OwnershipError extends Error {
  constructor(message) {
    super(message);
    this.name = 'OwnershipError';
    this.code = 'E_NOT_OWNER';
  }
}

export class UnavailableError extends Error {
  constructor(message) {
    super(message);
    this.name = 'UnavailableError';
    this.code = 'E_UNAVAILABLE';
  }
}

/** Who currently holds a task, or null when it sits in an unowned stage. */
export function currentOwner(project, taskId, env = process.env) {
  const found = locate(project, taskId, env);
  if (!found) return null;
  return AGENT_SCOPED.includes(found.stage) ? found.agent : null;
}

/**
 * Throw unless `agent` holds the task.
 * Used to gate enrichment: moving a task is not the only way to touch it.
 */
export function assertOwner(project, taskId, agent, env = process.env) {
  const found = locate(project, taskId, env);
  if (!found) throw new OwnershipError(`task not found: ${taskId}`);
  if (!AGENT_SCOPED.includes(found.stage)) {
    throw new OwnershipError(`task ${taskId} is in ${found.stage}/ and is held by nobody; it cannot be worked on`);
  }
  if (found.agent !== agent) {
    throw new OwnershipError(`task ${taskId} is held by ${found.agent}, not ${agent}`);
  }
  return found;
}

/**
 * Take exclusive possession: pending/<agent> -> progress/<agent>.
 *
 * The rename is the claim. A loser sees ENOENT and is told it lost, rather
 * than silently proceeding to work on a task someone else owns.
 *
 * `fromAgent` allows a shared inbox: several agents may race for a task
 * addressed to a queue name rather than to one of them personally.
 */
export function claim(project, taskId, agent, env = process.env, { fromAgent = null, role = ROLES.EXECUTOR } = {}) {
  assertSafeSegment(taskId, 'taskId');
  assertSafeSegment(agent, 'agent');

  const found = locate(project, taskId, env);
  if (!found) throw new UnavailableError(`task ${taskId} is not available: not found`);
  if (found.stage === STAGES.PROGRESS) {
    throw new UnavailableError(`task ${taskId} is not available: already in progress with ${found.agent}`);
  }
  if (found.stage !== STAGES.PENDING) {
    throw new UnavailableError(`task ${taskId} is not available: it is in ${found.stage}/, not an inbox`);
  }

  const inbox = found.agent;
  const allowed = fromAgent ? [fromAgent, agent] : [agent];
  if (!allowed.includes(inbox)) {
    throw new OwnershipError(`task ${taskId} is not in ${agent}'s inbox: it is addressed to ${inbox}`);
  }

  const dest = taskDir(project, STAGES.PROGRESS, taskId, agent, env);
  fs.mkdirSync(path.dirname(dest), { recursive: true });

  try {
    fs.renameSync(found.dir, dest);
  } catch (e) {
    if (e.code === 'ENOENT') {
      throw new UnavailableError(`task ${taskId} is not available: another agent claimed it first`);
    }
    if (e.code === 'ENOTEMPTY' || e.code === 'EEXIST') {
      throw new UnavailableError(`task ${taskId} is not available: already held at ${dest}`);
    }
    throw e;
  }

  appendEvent(dest, {
    type: REASONS.STARTED, by: agent, role,
    from: STAGES.PENDING, fromAgent: inbox,
    to: STAGES.PROGRESS, toAgent: agent,
    notes: inbox !== agent ? `claimed from shared inbox ${inbox}` : undefined,
  });
  writeLease(dest, agent, env);

  return { taskId, agent, dir: dest, stage: STAGES.PROGRESS, claimedFrom: inbox };
}

/**
 * Release a task back to an inbox without completing it.
 * The opposite of claim: ownership ends, and the journal says why.
 */
export function release(project, taskId, agent, { toAgent = null, notes = 'released' } = {}, env = process.env) {
  const found = assertOwner(project, taskId, agent, env);
  if (found.stage !== STAGES.PROGRESS) {
    throw new OwnershipError(`only a task in progress/ can be released; ${taskId} is in ${found.stage}/`);
  }
  const target = toAgent ?? agent;
  const dest = taskDir(project, STAGES.PENDING, taskId, target, env);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.renameSync(found.dir, dest);
  clearLease(dest);
  appendEvent(dest, {
    type: 'released', by: agent, role: ROLES.EXECUTOR,
    from: STAGES.PROGRESS, fromAgent: agent,
    to: STAGES.PENDING, toAgent: target, notes,
  });
  return { taskId, dir: dest, releasedBy: agent, toAgent: target };
}

// Wire the enrichment gate: openWork() consults this when given project+taskId.
registerOwnershipChecker((project, taskId, agent, env) => assertOwner(project, taskId, agent, env));

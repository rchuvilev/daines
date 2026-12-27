import os from 'node:os';
import path from 'node:path';

/**
 * Lifecycle stages. A task lives in exactly one of these at any moment.
 * @type {Readonly<Record<string, string>>}
 */
export const STAGES = Object.freeze({
  IN: 'in',
  PENDING: 'pending',
  PROGRESS: 'progress',
  AUDITING: 'auditing',
  OUT: 'out',
  ARCHIVED: 'archived',
});

/**
 * Stages that partition by agent name: <stage>/<Agent>/<TaskId>.
 * @type {readonly string[]}
 */
export const AGENT_SCOPED = Object.freeze([
  STAGES.PENDING,
  STAGES.PROGRESS,
  STAGES.AUDITING,
]);

/** @type {Readonly<Record<string, string>>} */
export const ROLES = Object.freeze({
  LEAD: 'Lead',
  MANAGER: 'Manager',
  EXECUTOR: 'Executor',
  AUDITOR: 'Auditor',
  BOSS: 'Boss',
});

/**
 * Why a task arrived where it is. Carried on every move.
 * @type {Readonly<Record<string, string>>}
 */
export const REASONS = Object.freeze({
  ASSIGNED: 'assigned',
  STARTED: 'started',
  SUBMITTED: 'submitted',
  PASSED: 'passed',
  REWORK: 'rework',
  ACCEPTED: 'accepted',
  REJECTED: 'rejected',
  REAUDIT: 'reaudit',
  CANCELED: 'canceled',
});

/**
 * Root of the bus. Override with DAINES_HOME (tests, or multiple buses).
 */
export function busRoot(env = process.env) {
  return env.DAINES_HOME ?? path.join(os.homedir(), '.daines');
}

/**
 * A task id must be a safe single path segment — it becomes a directory name.
 * Rejecting traversal here is what stops `../../etc` from escaping the bus.
 */
export function assertSafeSegment(value, label = 'segment') {
  if (typeof value !== 'string' || value.length === 0) {
    throw new TypeError(`${label} must be a non-empty string`);
  }
  if (value === '.' || value === '..') {
    throw new TypeError(`${label} must not be "." or ".."`);
  }
  if (/[/\\]/.test(value)) {
    throw new TypeError(`${label} must not contain a path separator: ${value}`);
  }
  if (value.includes('\0')) {
    throw new TypeError(`${label} must not contain a null byte`);
  }
  return value;
}

export function projectDir(project, env = process.env) {
  assertSafeSegment(project, 'project');
  return path.join(busRoot(env), project);
}

/**
 * Resolve the directory for a lifecycle location.
 * Agent-scoped stages require an agent; the others forbid one.
 */
export function stageDir(project, stage, agent = null, env = process.env) {
  const base = projectDir(project, env);
  if (!Object.values(STAGES).includes(stage)) {
    throw new TypeError(`unknown stage: ${stage}`);
  }
  if (AGENT_SCOPED.includes(stage)) {
    if (!agent) throw new TypeError(`stage "${stage}" requires an agent name`);
    assertSafeSegment(agent, 'agent');
    return path.join(base, stage, agent);
  }
  if (agent) throw new TypeError(`stage "${stage}" must not be agent-scoped`);
  return path.join(base, stage);
}

export function taskDir(project, stage, taskId, agent = null, env = process.env) {
  assertSafeSegment(taskId, 'taskId');
  return path.join(stageDir(project, stage, agent, env), taskId);
}

/** archived/ splits into done|canceled. */
export function archiveDir(project, outcome, env = process.env) {
  if (outcome !== 'done' && outcome !== 'canceled') {
    throw new TypeError(`archive outcome must be "done" or "canceled", got: ${outcome}`);
  }
  return path.join(projectDir(project, env), STAGES.ARCHIVED, outcome);
}

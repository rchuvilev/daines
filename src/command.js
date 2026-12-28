/**
 * doCommand(as(agent, role, taskId), command, flags, { project, env })
 *
 * The binding carries the authority; the command is only a verb. Permission is
 * decided by the capability object `as()` returns, so a role that cannot
 * perform a move has no method for it — the refusal happens at the binding,
 * not in a string comparison inside a handler.
 *
 * @typedef {object} CommandResult
 * @property {boolean} ok
 * @property {string}  command
 * @property {string}  [from]
 * @property {string}  [to]
 * @property {string}  [work]
 * @property {string}  [dir]    filesystem path the command produced
 * @property {string[]} [files] files written by a work command
 * @property {any}     [data]   payload of a read-only command
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  COMMANDS, FLAG_TYPES, UnknownFlagError,
  commandSpec, argumentSpec, allowedFlags, requiredFlags, usage,
} from './arguments.js';
import { CAPABILITY_NAMES, explain } from './roles.js';
import { STAGES, ROLES, REASONS } from './paths.js';
import { move, locate, inspect as inspectTask, list as listTasks } from './bus.js';
import { claim, release, assertOwner } from './ownership.js';
import { openWork, addResult, closeWork, readContext, contextBrief, recordWork } from './context.js';
import { rollup, readySubtasks } from './orchestration.js';
import { addCriterion, removeCriterion, readCriteria } from './criteria.js';
import { pollInbox } from './watch.js';
import { createTask, initProject, reclaim as reclaimTask, findAbandoned, heartbeat as beat } from './bus.js';
import { decompose } from './orchestration.js';

export class CommandError extends Error {
  constructor(message) {
    super(message);
    this.name = 'CommandError';
    this.code = 'E_COMMAND';
  }
}

/** The capability name a command needs on the binding. */
function capabilityFor(name) {
  const spec = commandSpec(name);
  return spec.reason ? CAPABILITY_NAMES[spec.reason] : null;
}

/**
 * Parse argv for one command into a validated flag object.
 * Validation is driven entirely by the dictionaries.
 *
 * @param {string} command
 * @param {string[]} argv
 * @returns {Record<string, string|string[]|boolean>}
 */
export function parseFlags(command, argv) {
  const spec = commandSpec(command);
  const allowed = new Set(spec.allowed);
  /** @type {Record<string, any>} */
  const flags = {};

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (!token.startsWith('--')) {
      throw new CommandError(`unexpected argument: ${token}\n  ${usage(command)}`);
    }

    let name = token.slice(2);
    let value = null;
    const eq = name.indexOf('=');
    if (eq !== -1) {
      value = name.slice(eq + 1);
      name = name.slice(0, eq);
    }

    // Unknown everywhere vs known but not for this command: different mistakes.
    const arg = argumentSpec(name);
    if (!allowed.has(name)) {
      throw new UnknownFlagError(
        `--${name} is not allowed for "${command}" (allowed: ${allowedFlags(command).map((f) => `--${f}`).join(', ') || 'none'})`,
      );
    }

    if (arg.type === FLAG_TYPES.BOOLEAN) {
      flags[name] = value === null ? true : value !== 'false';
      continue;
    }
    if (value === null) {
      value = argv[i + 1];
      if (value === undefined || value.startsWith('--')) {
        throw new CommandError(`--${name} needs a value\n  ${usage(command)}`);
      }
      i++;
    }
    if (arg.type === FLAG_TYPES.LIST) {
      (flags[name] ??= []).push(value);
    } else {
      flags[name] = value;
    }
  }

  assertRequired(command, flags);
  return flags;
}

function assertRequired(command, flags) {
  for (const name of requiredFlags(command)) {
    const value = flags[name];
    const missing = value === undefined
      || (Array.isArray(value) && value.length === 0)
      || (typeof value === 'string' && value.trim() === '');
    if (missing) {
      throw new CommandError(`missing required flag: --${name}\n  ${usage(command)}`);
    }
  }
}

/** Reject flags a caller passed programmatically, not via parseFlags. */
function assertFlagsAllowed(command, flags) {
  const allowed = new Set(allowedFlags(command));
  for (const name of Object.keys(flags)) {
    argumentSpec(name); // unknown anywhere -> UnknownFlagError
    if (!allowed.has(name)) {
      throw new UnknownFlagError(
        `--${name} is not allowed for "${command}" (allowed: ${[...allowed].map((f) => `--${f}`).join(', ') || 'none'})`,
      );
    }
  }
}

function assertBinding(binding) {
  const looksBound = binding
    && typeof binding === 'object'
    && typeof binding.capabilities === 'function'
    && typeof binding.at === 'function';
  if (!looksBound) {
    throw new CommandError('doCommand requires a binding from as(agent, role, taskId)');
  }
}

/**
 * Run a command on behalf of a bound agent.
 *
 * @param {import('./roles.js').RoleBinding} binding
 * @param {string} command
 * @param {Record<string, any>} [flags]
 * @param {{project?: string, env?: NodeJS.ProcessEnv}} [options]
 * @returns {CommandResult}
 */
export function doCommand(binding, command, flags = {}, { project, env = process.env } = {}) {
  assertBinding(binding);
  const spec = commandSpec(command);
  if (!project) throw new CommandError(`"${command}" requires a project`);

  assertFlagsAllowed(command, flags);
  assertRequired(command, flags);

  const { agent, role, taskId } = binding;
  if (spec.needsTask !== false && !taskId) {
    throw new CommandError(`"${command}" requires a task id: bind it with as(${agent}, ${role}, <taskId>)`);
  }

  // Read-only commands observe; any role may look.
  if (spec.readOnly) {
    return { ok: true, command, data: runReadOnly(command, { project, taskId, agent, flags, env }) };
  }

  if (spec.custom) {
    // Custom commands are not transitions, so the capability table cannot
    // gate them. Without this check any role could set requirements or write
    // work folders — the dictionary names an owner, so enforce it.
    if (spec.role !== role) {
      throw new CommandError(
        `${role} cannot run "${command}": it belongs to ${spec.role}`,
      );
    }
    return runCustom(command, { project, taskId, agent, role, flags, env });
  }

  // A lifecycle move: the binding must actually carry the capability.
  const capability = capabilityFor(command);
  const current = locate(project, taskId, env);
  if (!current) throw new CommandError(`task not found: ${taskId}`);

  const bound = binding.at(current.stage);
  if (typeof bound[capability] !== 'function') {
    // `start` on a task already in progress is a CLAIM CONFLICT, not a
    // capability problem: saying "Executor cannot start" would blame the role
    // when the real answer is that someone else holds the task.
    if (command === 'start' && current.stage === STAGES.PROGRESS) {
      throw new CommandError(
        `task ${taskId} is not available: already in progress with ${current.agent}`,
      );
    }
    throw new CommandError(
      `${role} cannot run "${command}" from ${current.stage}/: ${explain(role, capability, current.stage)}`,
    );
  }

  // Produces an inert plan; nothing has happened yet.
  const plan = bound[capability]({
    to: flags.to ?? null,
    notes: flags.notes ?? '',
    requirements: flags.requirements ?? [],
  });

  // `start` is a claim, which must be exclusive rather than a plain move.
  if (plan.reason === REASONS.STARTED) {
    const handle = claim(project, taskId, agent, env, { role });
    return { ok: true, command, from: current.stage, to: STAGES.PROGRESS, dir: handle.dir };
  }

  const result = move(project, taskId, {
    to: plan.to,
    role,
    reason: plan.reason,
    by: agent,
    toAgent: plan.toAgent,
    notes: plan.notes,
    // Copied, not passed through: the plan is frozen and must stay that way.
    requirements: [...plan.requirements],
    outcome: plan.outcome,
  }, env);

  return { ok: true, command, from: result.from, to: result.to, dir: result.dir };
}

function runReadOnly(command, { project, taskId, agent, flags, env }) {
  switch (command) {
    case 'inspect':
      return inspectTask(project, taskId, env);
    case 'list':
      return listTasks(project, flags.stage, flags.agent ?? null, env);
    case 'context': {
      const found = locate(project, taskId, env);
      if (!found) throw new CommandError(`task not found: ${taskId}`);
      return { ...readContext(found.dir), brief: contextBrief(found.dir) };
    }
    case 'ready':
      return readySubtasks(project, taskId, env);
    case 'rollup':
      return rollup(project, taskId, env, { gather: flags.gather === true });
    case 'criteria':
      return readCriteria(project, taskId, env);
    case 'abandoned':
      // `--since` shifts the judging clock forward, which makes lease expiry
      // testable and lets an operator ask "what would be stale in 10 minutes".
      return findAbandoned(project, Date.now() + Number(flags.since ?? 0), env);
    case 'watch':
      // Synchronous peek; the CLI layer does the actual waiting so the
      // library stays free of timers a caller did not ask for.
      return pollInbox(project, agent, env);
    default:
      throw new CommandError(`read-only command not implemented: ${command}`);
  }
}

function runCustom(command, { project, taskId, agent, role, flags, env }) {
  switch (command) {
    case 'work': {
      const found = locate(project, taskId, env);
      if (!found) throw new CommandError(`task not found: ${taskId}`);
      // project+taskId makes openWork enforce ownership.
      const w = openWork(found.dir, {
        role, agentId: agent, project, taskId, env, summary: flags.summary ?? '',
      });
      const files = [];
      if (flags.file) {
        addResult(w.dir, flags.file, flags.content ?? '');
        files.push(flags.file);
      }
      closeWork(w.dir, { summary: flags.summary ?? '', outcome: 'completed' });
      recordWork(found.dir, { role, agentId: agent, workName: w.name, summary: flags.summary ?? '', files });
      return { ok: true, command, work: w.name, dir: w.dir, files };
    }
    case 'init': {
      const dir = initProject(project, env);
      return { ok: true, command, data: { project, dir } };
    }
    case 'create': {
      const created = createTask(project, {
        id: flags.id,
        title: flags.title,
        description: flags.description ?? '',
        createdBy: agent,
        acceptance: flags.criterion ? [flags.criterion] : [],
      }, env);
      return { ok: true, command, data: { taskId: created.taskId, dir: created.dir } };
    }
    case 'decompose': {
      // "build:design,copy" => depends on design and copy. The colon keeps a
      // dependency graph expressible in flat shell arguments.
      const specs = (flags.subtask ?? []).map((raw) => {
        const [idPart, deps] = String(raw).split(':');
        return {
          id: idPart.trim(),
          title: idPart.trim(),
          dependsOn: deps ? deps.split(',').map((d) => d.trim()).filter(Boolean) : [],
        };
      });
      const subs = decompose(project, taskId, specs, { by: agent, role }, env);
      return { ok: true, command, data: { subtasks: subs.map((x) => x.taskId) } };
    }
    case 'next': {
      const inbox = flags.from ?? agent;
      const waiting = pollInbox(project, inbox, env);
      for (const candidate of waiting) {
        try {
          const handle = claim(project, candidate.taskId, agent, env, { fromAgent: inbox, role });
          return { ok: true, command, data: { taskId: handle.taskId, dir: handle.dir } };
        } catch {
          // Lost the race for this one; try the next.
        }
      }
      return { ok: true, command, data: null };
    }
    case 'heartbeat': {
      assertOwner(project, taskId, agent, env);
      beat(project, taskId, env);
      return { ok: true, command, data: { taskId, agent } };
    }
    case 'reclaim': {
      const res = reclaimTask(project, taskId, {
        by: agent, toAgent: flags.to ?? null, notes: flags.notes,
        // Same clock shift as `abandoned --since`: the two are used as a
        // pair, so an operator must be able to judge both from one moment.
        now: Date.now() + Number(flags.since ?? 0),
      }, env);
      return { ok: true, command, data: { taskId, previousAgent: res.previousAgent, newAgent: res.newAgent } };
    }
    case 'require': {
      const criteria = addCriterion(project, taskId, flags.criterion,
        { by: agent, notes: flags.notes ?? '' }, env);
      return { ok: true, command, data: { criteria } };
    }
    case 'unrequire': {
      const existed = removeCriterion(project, taskId, flags.criterion,
        { by: agent, notes: flags.notes ?? '' }, env);
      return { ok: true, command, data: { existed, criteria: readCriteria(project, taskId, env) } };
    }
    case 'release': {
      const res = release(project, taskId, agent, {
        toAgent: flags.to ?? null, notes: flags.notes ?? 'released',
      }, env);
      return { ok: true, command, to: STAGES.PENDING, dir: res.dir };
    }
    default:
      throw new CommandError(`custom command not implemented: ${command}`);
  }
}

/**
 * Roles as CONSTRAINTS, not actors.
 *
 * `as(agent, role, taskId)` is a pure function: it reads nothing from disk and
 * mutates nothing. It derives, from the transition table alone, the set of
 * moves this (role, current stage) pair may legally perform, and returns a
 * capability object exposing exactly those and nothing else.
 *
 * The consequence that matters: an illegal move is not "rejected at runtime",
 * it is ABSENT. `as(a, ROLES.EXECUTOR, t).accept` is undefined — there is no
 * method to call, so the mistake surfaces at the call site.
 */
import { TRANSITIONS, assertMovePayload } from './transitions.js';
import { STAGES, ROLES, REASONS, AGENT_SCOPED, assertSafeSegment } from './paths.js';

/**
 * An inert description of one legal move. Returned by a capability method;
 * performing it is someone else's job.
 *
 * @typedef {object} MovePlan
 * @property {string}   taskId
 * @property {string}   by
 * @property {string}   role
 * @property {number}   transition
 * @property {string}   from
 * @property {string}   to
 * @property {string}   reason
 * @property {string|null} toAgent
 * @property {string|null} outcome
 * @property {string}   notes
 * @property {readonly string[]} requirements
 */

/**
 * An agent bound to a role for one task.
 *
 * Capability methods are present ONLY for the moves this (role, stage) pair
 * may legally make, so an illegal move is absent rather than rejected. They
 * are typed as optional for exactly that reason: callers must check.
 *
 * @typedef {object} RoleBinding
 * @property {string} agent
 * @property {string} role
 * @property {string|null} taskId
 * @property {string|null} stage
 * @property {() => string[]} capabilities
 * @property {(name: string) => boolean} can
 * @property {(stage: string) => RoleBinding} at
 * @property {(args?: {to?: string|null, notes?: string, requirements?: string[], outcome?: string|null}) => MovePlan} [assign]
 * @property {(args?: {to?: string|null, notes?: string, requirements?: string[], outcome?: string|null}) => MovePlan} [start]
 * @property {(args?: {to?: string|null, notes?: string, requirements?: string[], outcome?: string|null}) => MovePlan} [submit]
 * @property {(args?: {to?: string|null, notes?: string, requirements?: string[], outcome?: string|null}) => MovePlan} [pass]
 * @property {(args?: {to?: string|null, notes?: string, requirements?: string[], outcome?: string|null}) => MovePlan} [bounce]
 * @property {(args?: {to?: string|null, notes?: string, requirements?: string[], outcome?: string|null}) => MovePlan} [accept]
 * @property {(args?: {to?: string|null, notes?: string, requirements?: string[], outcome?: string|null}) => MovePlan} [reject]
 * @property {(args?: {to?: string|null, notes?: string, requirements?: string[], outcome?: string|null}) => MovePlan} [reaudit]
 * @property {(args?: {to?: string|null, notes?: string, requirements?: string[], outcome?: string|null}) => MovePlan} [cancel]
 */

/** Stable method names for each transition reason. */
export const CAPABILITY_NAMES = Object.freeze({
  [REASONS.ASSIGNED]: 'assign',
  [REASONS.STARTED]: 'start',
  [REASONS.SUBMITTED]: 'submit',
  [REASONS.PASSED]: 'pass',
  [REASONS.REWORK]: 'bounce',
  [REASONS.ACCEPTED]: 'accept',
  [REASONS.REJECTED]: 'reject',
  [REASONS.REAUDIT]: 'reaudit',
  [REASONS.CANCELED]: 'cancel',
});

/** Does a transition need a destination agent to be meaningful? */
export function needsTargetAgent(rule) {
  return AGENT_SCOPED.includes(rule.to);
}

/**
 * Pure: every transition this role may perform, optionally narrowed to the
 * stage a task is currently in.
 */
export function routesFor(role, fromStage = null) {
  return TRANSITIONS.filter(
    (t) => t.role === role && (fromStage === null || t.from === fromStage || t.from === null),
  );
}

/**
 * Capabilities a role holds that are NOT lifecycle transitions.
 * Declared here so a binding reports the role's full surface: a Manager owns
 * requirements without moving a task between stages, and a role that reported
 * "nothing" would be lying about what it may do.
 */
export const CUSTOM_CAPABILITIES = Object.freeze({
  [ROLES.MANAGER]: Object.freeze(['require', 'unrequire']),
  [ROLES.EXECUTOR]: Object.freeze(['work', 'release']),
});

/** Pure: the capability names this role has from a given stage. */
export function capabilitiesFor(role, fromStage = null) {
  const fromTable = routesFor(role, fromStage).map((t) => CAPABILITY_NAMES[t.reason]);
  return [...new Set([...fromTable, ...(CUSTOM_CAPABILITIES[role] ?? [])])].sort();
}

/**
 * Pure: a plan describing one legal move. Contains no side effects — it is a
 * value the caller can inspect, assert on, log, or hand to an executor.
 */
export function planMove({ agent, role, taskId, fromStage, rule, toAgent, notes, requirements, outcome }) {
  assertMovePayload(rule, { notes, requirements });

  // A sameAgent move (pending -> progress) keeps the task with its holder, so
  // the bound agent IS the target; demanding it again would be noise, and
  // allowing a different one would be task theft.
  if (rule.sameAgent) {
    if (toAgent && toAgent !== agent) {
      throw new Error(
        `${CAPABILITY_NAMES[rule.reason]}() must stay with ${agent}: a task cannot be handed to ${toAgent} at this step`,
      );
    }
    toAgent = agent;
  }

  if (needsTargetAgent(rule) && !toAgent) {
    throw new Error(
      `${CAPABILITY_NAMES[rule.reason]}() requires a target agent: ${rule.to}/ is agent-scoped`,
    );
  }
  if (!needsTargetAgent(rule) && toAgent) {
    throw new Error(`${CAPABILITY_NAMES[rule.reason]}() takes no target agent: ${rule.to}/ is not agent-scoped`);
  }
  if (toAgent) assertSafeSegment(toAgent, 'toAgent');

  return Object.freeze({
    taskId,
    by: agent,
    role,
    transition: rule.id,
    from: fromStage,
    to: rule.to,
    reason: rule.reason,
    toAgent: toAgent ?? null,
    outcome: rule.outcome ?? outcome ?? null,
    notes: notes ?? '',
    requirements: requirements ?? [],
  });
}

/**
 * Bind an agent to a role for one task.
 *
 * Pure by construction: `stage` is supplied by the caller rather than read
 * from disk, so the same binding can be reasoned about, tested, and planned
 * without touching the filesystem. The returned object exposes one method per
 * legal route plus `can()` / `capabilities()` for introspection.
 */
/**
 * @param {string} agent
 * @param {string} role
 * @param {string|null} [taskId]
 * @param {{stage?: string|null}} [options]
 * @returns {RoleBinding}
 */
export function as(agent, role, taskId, { stage = null } = {}) {
  assertSafeSegment(agent, 'agent');
  if (!Object.values(ROLES).includes(role)) {
    throw new TypeError(`unknown role: ${role} (expected one of ${Object.values(ROLES).join(', ')})`);
  }
  if (taskId !== null && taskId !== undefined) assertSafeSegment(taskId, 'taskId');

  const rules = routesFor(role, stage);
  const api = {
    agent,
    role,
    taskId: taskId ?? null,
    stage,
    capabilities: () => capabilitiesFor(role, stage),
    can: (name) => capabilitiesFor(role, stage).includes(name),
    /** Re-bind to a known stage; returns a NEW binding, leaving this one intact. */
    at: (nextStage) => as(agent, role, taskId, { stage: nextStage }),
  };

  for (const rule of rules) {
    const name = CAPABILITY_NAMES[rule.reason];
    if (api[name]) continue; // cancel is listed per-role; first match wins
    api[name] = ({ to = null, notes = '', requirements = [], outcome = null } = {}) =>
      planMove({
        agent, role, taskId,
        fromStage: stage ?? rule.from,
        rule, toAgent: to, notes, requirements, outcome,
      });
  }

  return Object.freeze(api);
}

/**
 * Explain why a capability is unavailable — turns a missing method from a
 * silent `undefined` into a sentence naming who may do it instead.
 */
export function explain(role, capability, fromStage = null) {
  const byName = TRANSITIONS.filter((t) => CAPABILITY_NAMES[t.reason] === capability);
  if (byName.length === 0) return `no such capability: ${capability}`;

  let owners = byName.filter((t) => fromStage === null || t.from === fromStage || t.from === null);
  if (owners.length === 0) {
    // The capability exists but not from this stage. Naming WHO owns it is
    // more useful than claiming it does not exist, which is what a
    // stage-filtered empty result used to report.
    const roles = [...new Set(byName.map((t) => t.role))];
    const stages = [...new Set(byName.map((t) => t.from ?? 'any'))];
    if (!roles.includes(role)) {
      return `${capability}() belongs to ${roles.join(' or ')}, not ${role}`;
    }
    return `${role} may ${capability}() only from: ${stages.join(', ')}, not ${fromStage}`;
  }
  const roles = [...new Set(owners.map((t) => t.role))];
  if (roles.includes(role)) {
    const stages = [...new Set(owners.filter((t) => t.role === role).map((t) => t.from ?? 'any'))];
    return `${role} may ${capability}() only from: ${stages.join(', ')}`;
  }
  return `${capability}() belongs to ${roles.join(' or ')}, not ${role}`;
}

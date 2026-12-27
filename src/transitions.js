import { STAGES, ROLES, REASONS } from './paths.js';

/**
 * The complete set of legal moves. Anything not listed here is an error.
 *
 * Encoded deliberately as data: the lifecycle is a specification, not control
 * flow, so it can be asserted against directly in tests.
 */
export const TRANSITIONS = Object.freeze([
  { id: 1, from: STAGES.IN, to: STAGES.PENDING, role: ROLES.LEAD, reason: REASONS.ASSIGNED, requiresNotes: false },
  { id: 2, from: STAGES.PENDING, to: STAGES.PROGRESS, role: ROLES.EXECUTOR, reason: REASONS.STARTED, requiresNotes: false, sameAgent: true },
  { id: 3, from: STAGES.PROGRESS, to: STAGES.AUDITING, role: ROLES.EXECUTOR, reason: REASONS.SUBMITTED, requiresNotes: false },
  { id: 4, from: STAGES.AUDITING, to: STAGES.OUT, role: ROLES.AUDITOR, reason: REASONS.PASSED, requiresNotes: false },
  // Auditor bounces work back to an Executor — findings are mandatory.
  { id: 5, from: STAGES.AUDITING, to: STAGES.PENDING, role: ROLES.AUDITOR, reason: REASONS.REWORK, requiresNotes: true },
  { id: 6, from: STAGES.OUT, to: STAGES.ARCHIVED, role: ROLES.BOSS, reason: REASONS.ACCEPTED, requiresNotes: true, outcome: 'done' },
  // Boss rejection goes to the LEAD (never straight to the Auditor).
  { id: 7, from: STAGES.OUT, to: STAGES.IN, role: ROLES.BOSS, reason: REASONS.REJECTED, requiresNotes: true },
  // Lead translates the rejection into concrete unverified requirements.
  { id: 8, from: STAGES.IN, to: STAGES.AUDITING, role: ROLES.LEAD, reason: REASONS.REAUDIT, requiresNotes: true, requiresRequirements: true },
  { id: 9, from: null, to: STAGES.ARCHIVED, role: ROLES.LEAD, reason: REASONS.CANCELED, requiresNotes: true, outcome: 'canceled' },
  { id: 9, from: null, to: STAGES.ARCHIVED, role: ROLES.BOSS, reason: REASONS.CANCELED, requiresNotes: true, outcome: 'canceled' },
]);

/**
 * Find the rule for a move, or explain precisely why it is illegal.
 * `from: null` matches any stage (cancel).
 */
export function findTransition({ from, to, role, reason }) {
  const match = TRANSITIONS.find(
    (t) =>
      (t.from === from || t.from === null) &&
      t.to === to &&
      t.role === role &&
      t.reason === reason,
  );
  if (match) return match;

  const sameRoute = TRANSITIONS.filter((t) => (t.from === from || t.from === null) && t.to === to);
  if (sameRoute.length > 0) {
    const roles = [...new Set(sameRoute.map((t) => t.role))].join('|');
    const reasons = [...new Set(sameRoute.map((t) => t.reason))].join('|');
    throw new Error(
      `illegal move ${from} -> ${to} as ${role}/${reason}; that route allows role=${roles} reason=${reasons}`,
    );
  }
  const routes = [...new Set(TRANSITIONS.filter((t) => t.from === from).map((t) => t.to))];
  throw new Error(
    `illegal move ${from} -> ${to}; from "${from}" the only routes are: ${routes.length ? routes.join(', ') : '(none)'}`,
  );
}

/**
 * Validate the payload a move must carry (notes, requirements).
 * @param {{id: number, reason: string, requiresNotes?: boolean, requiresRequirements?: boolean}} rule
 * @param {{notes?: string, requirements?: string[]}} [payload]
 * @returns {true}
 */
export function assertMovePayload(rule, { notes, requirements } = {}) {
  if (rule.requiresNotes && (!notes || String(notes).trim() === '')) {
    throw new Error(`transition ${rule.id} (${rule.reason}) requires notes explaining why`);
  }
  if (rule.requiresRequirements) {
    if (!Array.isArray(requirements) || requirements.length === 0) {
      throw new Error(
        `transition ${rule.id} (${rule.reason}) requires a non-empty requirements list: ` +
          'the Lead must state which requirements were unverified or missing',
      );
    }
  }
  return true;
}

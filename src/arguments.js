/**
 * Argument dictionaries: the definitive sets of permissible flags.
 *
 * These are DATA, deliberately kept in their own file. The parser owns no list
 * of its own, so the accepted surface cannot drift from the documented one —
 * there is only one place to change and only one place to read.
 *
 * @typedef {'string'|'list'|'boolean'} FlagType
 *
 * @typedef {object} ArgumentSpec
 * @property {FlagType} type        how the value is parsed
 * @property {string}   describe    one-line help text
 * @property {string}   [placeholder] shown in usage, e.g. <agent>
 *
 * @typedef {object} CommandSpec
 * @property {string}   role        the role permitted to invoke it
 * @property {string}   describe    one-line help text
 * @property {readonly string[]} allowed    every flag this command accepts
 * @property {readonly string[]} [required] the subset that must be present
 * @property {string}   [reason]    transition reason it performs
 * @property {boolean}  [readOnly]  true when it only reads state
 * @property {boolean}  [custom]    true when it is not a plain transition
 * @property {boolean}  [needsTask] false for project-wide commands
 */
import { ROLES, REASONS, STAGES } from './paths.js';

export class UnknownFlagError extends Error {
  constructor(message) {
    super(message);
    this.name = 'UnknownFlagError';
    this.code = 'E_UNKNOWN_FLAG';
  }
}

/** @type {{STRING: 'string', LIST: 'list', BOOLEAN: 'boolean'}} */
export const FLAG_TYPES = Object.freeze({
  STRING: 'string',
  LIST: 'list',
  BOOLEAN: 'boolean',
});

/**
 * Every flag the CLI understands, declared once.
 * @type {Readonly<Record<string, ArgumentSpec>>}
 */
export const ARGUMENTS = Object.freeze({
  to: Object.freeze({
    type: FLAG_TYPES.STRING,
    placeholder: '<agent>',
    describe: 'destination agent for an agent-scoped stage',
  }),
  notes: Object.freeze({
    type: FLAG_TYPES.STRING,
    placeholder: '<text>',
    describe: 'why this move is being made; mandatory on every bounce',
  }),
  requirements: Object.freeze({
    type: FLAG_TYPES.LIST,
    placeholder: '<requirement>',
    describe: 'an unverified or missing requirement; repeat for several',
  }),
  summary: Object.freeze({
    type: FLAG_TYPES.STRING,
    placeholder: '<text>',
    describe: 'short description of the work contributed',
  }),
  file: Object.freeze({
    type: FLAG_TYPES.STRING,
    placeholder: '<name>',
    describe: 'result file to write into the work folder',
  }),
  content: Object.freeze({
    type: FLAG_TYPES.STRING,
    placeholder: '<text>',
    describe: 'contents for --file',
  }),
  stage: Object.freeze({
    type: FLAG_TYPES.STRING,
    placeholder: '<stage>',
    describe: `lifecycle stage to list: ${Object.values(STAGES).join('|')}`,
  }),
  agent: Object.freeze({
    type: FLAG_TYPES.STRING,
    placeholder: '<agent>',
    describe: 'narrow a listing to one agent',
  }),
  criterion: Object.freeze({
    type: FLAG_TYPES.STRING,
    placeholder: '<text>',
    describe: 'an acceptance criterion the work must satisfy',
  }),
  id: Object.freeze({
    type: FLAG_TYPES.STRING,
    placeholder: '<task-id>',
    describe: 'explicit task id; generated from the title when omitted',
  }),
  title: Object.freeze({
    type: FLAG_TYPES.STRING,
    placeholder: '<text>',
    describe: 'what the task is',
  }),
  description: Object.freeze({
    type: FLAG_TYPES.STRING,
    placeholder: '<text>',
    describe: 'longer explanation of the task',
  }),
  subtask: Object.freeze({
    type: FLAG_TYPES.LIST,
    placeholder: '<id[:dep,dep]>',
    describe: 'a subtask, optionally with dependencies after a colon; repeat for several',
  }),
  from: Object.freeze({
    type: FLAG_TYPES.STRING,
    placeholder: '<inbox>',
    describe: 'shared inbox to take work from',
  }),
  since: Object.freeze({
    type: FLAG_TYPES.STRING,
    placeholder: '<ms>',
    describe: 'look this many milliseconds into the future when judging leases',
  }),
  timeout: Object.freeze({
    type: FLAG_TYPES.STRING,
    placeholder: '<ms>',
    describe: 'how long to wait before giving up (0 = forever)',
  }),
  gather: Object.freeze({
    type: FLAG_TYPES.BOOLEAN,
    describe: 'fold completed subtask results into the parent',
  }),
});

/**
 * Every command, the role that may invoke it, and its permissible flags.
 * @type {Readonly<Record<string, CommandSpec>>}
 */
export const COMMANDS = Object.freeze({
  // --- lifecycle transitions ---
  assign: Object.freeze({
    role: ROLES.LEAD,
    reason: REASONS.ASSIGNED,
    describe: 'hand an unsorted task to an executor inbox',
    allowed: Object.freeze(['to', 'notes']),
    required: Object.freeze(['to']),
  }),
  start: Object.freeze({
    role: ROLES.EXECUTOR,
    reason: REASONS.STARTED,
    describe: 'claim a task from your inbox and begin work',
    // No --to: a claim keeps the task with its bound agent.
    allowed: Object.freeze([]),
  }),
  submit: Object.freeze({
    role: ROLES.EXECUTOR,
    reason: REASONS.SUBMITTED,
    describe: 'hand finished work to an auditor',
    allowed: Object.freeze(['to', 'notes']),
    required: Object.freeze(['to']),
  }),
  pass: Object.freeze({
    role: ROLES.AUDITOR,
    reason: REASONS.PASSED,
    describe: 'accept the audit and send the task to the boss',
    allowed: Object.freeze(['notes']),
  }),
  bounce: Object.freeze({
    role: ROLES.AUDITOR,
    reason: REASONS.REWORK,
    describe: 'return work to an executor with findings',
    allowed: Object.freeze(['to', 'notes']),
    required: Object.freeze(['to', 'notes']),
  }),
  accept: Object.freeze({
    role: ROLES.BOSS,
    reason: REASONS.ACCEPTED,
    describe: 'approve the task and archive it as done',
    allowed: Object.freeze(['notes']),
    required: Object.freeze(['notes']),
  }),
  reject: Object.freeze({
    role: ROLES.BOSS,
    reason: REASONS.REJECTED,
    // Rejection returns to the LEAD, never straight to the auditor.
    describe: 'send the task back to the lead with reasoning',
    allowed: Object.freeze(['notes']),
    required: Object.freeze(['notes']),
  }),
  reaudit: Object.freeze({
    role: ROLES.LEAD,
    reason: REASONS.REAUDIT,
    describe: 'return a rejected task to audit, naming what went unverified',
    allowed: Object.freeze(['to', 'notes', 'requirements']),
    required: Object.freeze(['to', 'notes', 'requirements']),
  }),
  cancel: Object.freeze({
    role: ROLES.LEAD,
    reason: REASONS.CANCELED,
    describe: 'drop a task, recording why',
    allowed: Object.freeze(['notes']),
    required: Object.freeze(['notes']),
  }),

  // --- not plain transitions ---
  work: Object.freeze({
    role: ROLES.EXECUTOR,
    custom: true,
    describe: 'append a work folder with result files to the task',
    allowed: Object.freeze(['summary', 'file', 'content']),
  }),
  release: Object.freeze({
    role: ROLES.EXECUTOR,
    custom: true,
    describe: 'return a claimed task to an inbox without finishing it',
    allowed: Object.freeze(['to', 'notes']),
  }),

  // --- project and task setup ---
  init: Object.freeze({
    role: ROLES.LEAD,
    custom: true,
    needsTask: false,
    describe: 'create the lifecycle directories for a project',
    allowed: Object.freeze([]),
  }),
  create: Object.freeze({
    role: ROLES.LEAD,
    custom: true,
    needsTask: false,
    describe: 'create a task in in/',
    allowed: Object.freeze(['id', 'title', 'description', 'criterion']),
    required: Object.freeze(['title']),
  }),
  decompose: Object.freeze({
    role: ROLES.LEAD,
    custom: true,
    describe: 'split a task into subtasks, optionally with dependencies',
    allowed: Object.freeze(['subtask']),
    required: Object.freeze(['subtask']),
  }),

  // --- taking work ---
  next: Object.freeze({
    role: ROLES.EXECUTOR,
    custom: true,
    needsTask: false,
    describe: 'claim the first task waiting in your inbox',
    allowed: Object.freeze(['from']),
  }),
  heartbeat: Object.freeze({
    role: ROLES.EXECUTOR,
    custom: true,
    describe: 'refresh the lease on a task you hold during long work',
    allowed: Object.freeze([]),
  }),

  // --- crash recovery ---
  abandoned: Object.freeze({
    role: ROLES.LEAD,
    readOnly: true,
    needsTask: false,
    describe: 'tasks whose holder stopped refreshing its lease',
    allowed: Object.freeze(['since']),
  }),
  reclaim: Object.freeze({
    role: ROLES.LEAD,
    custom: true,
    describe: 'return an abandoned task to an inbox',
    allowed: Object.freeze(['to', 'notes', 'since']),
    required: Object.freeze(['notes']),
  }),

  // --- Manager: requirements and acceptance criteria ---
  require: Object.freeze({
    role: ROLES.MANAGER,
    custom: true,
    describe: 'add an acceptance criterion the work must satisfy',
    allowed: Object.freeze(['criterion', 'notes']),
    required: Object.freeze(['criterion']),
  }),
  unrequire: Object.freeze({
    role: ROLES.MANAGER,
    custom: true,
    describe: 'drop an acceptance criterion',
    allowed: Object.freeze(['criterion', 'notes']),
    required: Object.freeze(['criterion']),
  }),

  // --- read-only ---
  watch: Object.freeze({
    role: ROLES.EXECUTOR,
    readOnly: true,
    needsTask: false,
    describe: 'wait until a task appears in your inbox, then print it',
    allowed: Object.freeze(['timeout']),
  }),
  criteria: Object.freeze({
    role: ROLES.LEAD,
    readOnly: true,
    describe: 'show the acceptance criteria a task must satisfy',
    allowed: Object.freeze([]),
  }),
  list: Object.freeze({
    role: ROLES.LEAD,
    readOnly: true,
    needsTask: false,
    describe: 'list tasks in a stage',
    allowed: Object.freeze(['stage', 'agent']),
    required: Object.freeze(['stage']),
  }),
  inspect: Object.freeze({
    role: ROLES.LEAD,
    readOnly: true,
    describe: 'show a task: stage, holder, reason, journal',
    allowed: Object.freeze([]),
  }),
  context: Object.freeze({
    role: ROLES.LEAD,
    readOnly: true,
    describe: 'show the accumulated context a next agent would receive',
    allowed: Object.freeze([]),
  }),
  ready: Object.freeze({
    role: ROLES.LEAD,
    readOnly: true,
    describe: 'subtasks whose dependencies are satisfied',
    allowed: Object.freeze([]),
  }),
  rollup: Object.freeze({
    role: ROLES.LEAD,
    readOnly: true,
    describe: 'progress across a parent task subtasks',
    allowed: Object.freeze(['gather']),
  }),
});

/** Cancel is also available to the Boss; the table lists it per role. */
export const EXTRA_ROLE_COMMANDS = Object.freeze({
  [ROLES.BOSS]: Object.freeze(['cancel']),
});

/**
 * @param {string} name
 * @returns {CommandSpec}
 */
export function commandSpec(name) {
  const spec = COMMANDS[name];
  if (!spec) {
    throw new Error(`unknown command: ${name} (expected one of ${Object.keys(COMMANDS).join(', ')})`);
  }
  return spec;
}

/**
 * @param {string} name
 * @returns {ArgumentSpec}
 */
export function argumentSpec(name) {
  const spec = ARGUMENTS[name];
  if (!spec) {
    throw new UnknownFlagError(`unknown flag: --${name} (known flags: ${Object.keys(ARGUMENTS).map((f) => `--${f}`).join(', ')})`);
  }
  return spec;
}

/** @param {string} name @returns {string[]} */
export function allowedFlags(name) {
  return [...commandSpec(name).allowed];
}

/** @param {string} name @returns {string[]} */
export function requiredFlags(name) {
  return [...(commandSpec(name).required ?? [])];
}

/** @param {string} name @returns {boolean} */
export function isKnownCommand(name) {
  return Object.prototype.hasOwnProperty.call(COMMANDS, name);
}

/** Commands a role may invoke, read-only ones excluded. @returns {string[]} */
export function commandsForRole(role) {
  const own = Object.entries(COMMANDS)
    .filter(([, spec]) => spec.role === role && !spec.readOnly)
    .map(([name]) => name);
  return [...new Set([...own, ...(EXTRA_ROLE_COMMANDS[role] ?? [])])];
}

/** Usage line for one command, built from the dictionaries. @returns {string} */
export function usage(name) {
  const spec = commandSpec(name);
  const required = new Set(spec.required ?? []);
  const parts = spec.allowed.map((flag) => {
    const arg = ARGUMENTS[flag];
    const body = arg.type === FLAG_TYPES.BOOLEAN ? `--${flag}` : `--${flag} ${arg.placeholder ?? '<value>'}`;
    return required.has(flag) ? body : `[${body}]`;
  });
  return `daines ${name} ${parts.join(' ')}`.trim();
}

/**
 * The argument dictionaries.
 *
 * TDD: written before src/arguments.js exists. The point of a separate file is
 * that the set of permissible flags becomes DATA — inspectable, testable, and
 * impossible to drift from the parser, because the parser has no list of its own.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ARGUMENTS, COMMANDS, FLAG_TYPES,
  argumentSpec, commandSpec, allowedFlags, requiredFlags,
  isKnownCommand, commandsForRole, usage, UnknownFlagError,
} from '../src/arguments.js';
import { ROLES, STAGES, REASONS } from '../src/paths.js';

// --- shape of the dictionaries ---

test('ARGUMENTS is a dictionary keyed by flag name', () => {
  assert.equal(typeof ARGUMENTS, 'object');
  for (const [name, spec] of Object.entries(ARGUMENTS)) {
    assert.match(name, /^[a-z][a-zA-Z]*$/, `flag ${name} must be camelCase without dashes`);
    assert.ok(spec.type, `${name} has no type`);
    assert.ok(Object.values(FLAG_TYPES).includes(spec.type), `${name} has unknown type ${spec.type}`);
    assert.ok(spec.describe, `${name} has no description`);
  }
});

test('COMMANDS is a dictionary keyed by command name', () => {
  for (const [name, spec] of Object.entries(COMMANDS)) {
    assert.match(name, /^[a-z][a-z-]*$/, `command ${name} must be lower-kebab`);
    assert.ok(spec.role, `${name} declares no role`);
    assert.ok(Object.values(ROLES).includes(spec.role), `${name} has unknown role ${spec.role}`);
    assert.ok(Array.isArray(spec.allowed), `${name} has no allowed list`);
    assert.ok(spec.describe, `${name} has no description`);
  }
});

test('every flag referenced by a command exists in ARGUMENTS', () => {
  const unknown = [];
  for (const [name, spec] of Object.entries(COMMANDS)) {
    for (const flag of [...spec.allowed, ...(spec.required ?? [])]) {
      if (!ARGUMENTS[flag]) unknown.push(`${name}:${flag}`);
    }
  }
  assert.deepEqual(unknown, [], `commands reference undefined flags: ${unknown.join(', ')}`);
});

test('every required flag is also listed as allowed', () => {
  for (const [name, spec] of Object.entries(COMMANDS)) {
    for (const flag of spec.required ?? []) {
      assert.ok(spec.allowed.includes(flag), `${name}: required flag "${flag}" is not in allowed`);
    }
  }
});

test('no flag is declared twice in one command', () => {
  for (const [name, spec] of Object.entries(COMMANDS)) {
    assert.equal(new Set(spec.allowed).size, spec.allowed.length, `${name} lists a flag twice`);
  }
});

test('the dictionaries are frozen so a caller cannot widen the contract', () => {
  assert.ok(Object.isFrozen(ARGUMENTS));
  assert.ok(Object.isFrozen(COMMANDS));
  assert.throws(() => { 'use strict'; COMMANDS.assign.allowed.push('anything'); });
});

// --- lookups ---

test('commandSpec and argumentSpec return specs or throw clearly', () => {
  assert.equal(commandSpec('assign').role, ROLES.LEAD);
  assert.equal(argumentSpec('to').type, FLAG_TYPES.STRING);
  assert.throws(() => commandSpec('fly'), /unknown command: fly/);
  assert.throws(() => argumentSpec('nope'), UnknownFlagError);
});

test('allowedFlags and requiredFlags describe one command', () => {
  assert.ok(allowedFlags('assign').includes('to'));
  assert.deepEqual(requiredFlags('assign'), ['to']);
  assert.deepEqual(requiredFlags('pass'), []);
});

test('isKnownCommand answers without throwing', () => {
  assert.equal(isKnownCommand('assign'), true);
  assert.equal(isKnownCommand('fly'), false);
});

test('commandsForRole lists what a role may invoke', () => {
  assert.deepEqual(commandsForRole(ROLES.BOSS).sort(), ['accept', 'cancel', 'reject']);
  assert.deepEqual(commandsForRole(ROLES.EXECUTOR).sort(),
    ['heartbeat', 'next', 'release', 'start', 'submit', 'work']);
  assert.deepEqual(commandsForRole(ROLES.MANAGER).sort(), ['require', 'unrequire']);
});

// --- the lifecycle is reflected faithfully ---

test('each lifecycle command names the transition reason it performs', () => {
  assert.equal(COMMANDS.assign.reason, REASONS.ASSIGNED);
  assert.equal(COMMANDS.start.reason, REASONS.STARTED);
  assert.equal(COMMANDS.submit.reason, REASONS.SUBMITTED);
  assert.equal(COMMANDS.pass.reason, REASONS.PASSED);
  assert.equal(COMMANDS.bounce.reason, REASONS.REWORK);
  assert.equal(COMMANDS.accept.reason, REASONS.ACCEPTED);
  assert.equal(COMMANDS.reject.reason, REASONS.REJECTED);
  assert.equal(COMMANDS.reaudit.reason, REASONS.REAUDIT);
  assert.equal(COMMANDS.cancel.reason, REASONS.CANCELED);
});

test('commands that must explain themselves require notes', () => {
  // Mirrors requiresNotes in the transition table: a bounce without findings
  // is exactly the silent handoff the bus exists to prevent.
  for (const name of ['bounce', 'accept', 'reject', 'reaudit', 'cancel']) {
    assert.ok(requiredFlags(name).includes('notes'), `${name} must require notes`);
  }
});

test('reaudit requires the unverified requirements list', () => {
  assert.ok(requiredFlags('reaudit').includes('requirements'));
});

test('commands targeting an agent-scoped stage require --to', () => {
  for (const name of ['assign', 'submit', 'bounce']) {
    assert.ok(requiredFlags(name).includes('to'), `${name} must require --to`);
  }
});

test('commands targeting a flat stage do not accept --to', () => {
  for (const name of ['pass', 'reject', 'accept']) {
    assert.ok(!allowedFlags(name).includes('to'), `${name} must not accept --to`);
  }
});

test('start takes no --to: the task stays with its bound agent', () => {
  assert.ok(!allowedFlags('start').includes('to'));
});

// --- read-only commands ---

test('query commands declare themselves read-only', () => {
  for (const name of ['list', 'inspect', 'context', 'ready', 'rollup']) {
    assert.equal(COMMANDS[name].readOnly, true, `${name} should be read-only`);
  }
  assert.notEqual(COMMANDS.assign.readOnly, true);
});

test('every command is either read-only or names a reason', () => {
  for (const [name, spec] of Object.entries(COMMANDS)) {
    const ok = spec.readOnly === true || Boolean(spec.reason) || Boolean(spec.custom);
    assert.ok(ok, `${name} neither reads, names a reason, nor is marked custom`);
  }
});

// --- flag types cover what the CLI must parse ---

test('FLAG_TYPES covers string, list, boolean and the dictionaries use them', () => {
  assert.ok(FLAG_TYPES.STRING && FLAG_TYPES.LIST && FLAG_TYPES.BOOLEAN);
  const used = new Set(Object.values(ARGUMENTS).map((a) => a.type));
  assert.ok(used.has(FLAG_TYPES.STRING));
  assert.ok(used.has(FLAG_TYPES.LIST), 'requirements must be a list type');
});

test('requirements is a list flag so it can be repeated', () => {
  assert.equal(ARGUMENTS.requirements.type, FLAG_TYPES.LIST);
});

test('usage is built from the dictionaries, marking optional flags', () => {
  // Required flags appear bare, optional ones in brackets, so the help text
  // cannot disagree with what the parser enforces.
  const line = usage('reaudit');
  assert.match(line, /^daines reaudit/);
  assert.match(line, /--to <agent>/);
  assert.match(line, /--requirements <requirement>/);
  assert.ok(!line.includes('[--to'), '--to is required for reaudit');

  assert.match(usage('assign'), /\[--notes <text>\]/);
  assert.equal(usage('start'), 'daines start');
  assert.match(usage('rollup'), /\[--gather\]/, 'a boolean flag takes no placeholder');
});

test('every command produces a usage line without throwing', () => {
  for (const name of Object.keys(COMMANDS)) {
    assert.ok(usage(name).startsWith(`daines ${name}`), name);
  }
});

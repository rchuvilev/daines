/**
 * The TDD discipline, enforced by the suite itself.
 *
 * A convention that lives only in a README decays silently. These checks fail
 * loudly when the project drifts away from test-first, so the rule is visible
 * at the moment it is broken rather than at review time.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC = path.join(ROOT, 'src');
const TEST = path.join(ROOT, 'test');

/** Modules that are composition roots and carry no independent logic. */
const EXEMPT = new Set(['index.js']);

function sourceModules() {
  return fs.readdirSync(SRC).filter((f) => f.endsWith('.js') && !EXEMPT.has(f));
}

function testFiles() {
  return fs.readdirSync(TEST).filter((f) => f.endsWith('.test.js'));
}

test('every source module is exercised by the test suite', () => {
  const bodies = testFiles().map((f) => fs.readFileSync(path.join(TEST, f), 'utf8')).join('\n');
  const untested = sourceModules().filter((m) => !bodies.includes(`/src/${m}`));
  assert.deepEqual(untested, [], `source modules with no test importing them: ${untested.join(', ')}`);
});

test('every exported function is referenced by a test', () => {
  const bodies = testFiles().map((f) => fs.readFileSync(path.join(TEST, f), 'utf8')).join('\n');
  const unreferenced = [];

  for (const module of sourceModules()) {
    const src = fs.readFileSync(path.join(SRC, module), 'utf8');
    const names = [...src.matchAll(/^export (?:async )?function (\w+)/gm)].map((m) => m[1]);
    for (const name of names) {
      // Word-boundary match so `list` does not match `listAll`.
      if (!new RegExp(`\\b${name}\\b`).test(bodies)) unreferenced.push(`${module}:${name}`);
    }
  }
  assert.deepEqual(unreferenced, [], `exported but never referenced in tests: ${unreferenced.join(', ')}`);
});

test('the suite covers the lifecycle invariants by name', () => {
  // These are the properties the bus exists to guarantee. If a test covering
  // one disappears, this fails rather than the guarantee quietly lapsing.
  const bodies = testFiles().map((f) => fs.readFileSync(path.join(TEST, f), 'utf8')).join('\n').toLowerCase();
  const required = [
    'exactly one',        // single ownership
    'multi-process',      // contention proven across real processes
    'illegal move',       // the transition table is enforced
    'requires notes',     // bounces must explain themselves
    'lease',              // abandoned work is recoverable
    'cycle',              // dependency graph is acyclic
    'path separator',     // task ids cannot escape the bus
  ];
  const missing = required.filter((topic) => !bodies.includes(topic));
  assert.deepEqual(missing, [], `lifecycle invariants no longer covered: ${missing.join(', ')}`);
});

test('no test file is empty or placeholder-only', () => {
  for (const f of testFiles()) {
    const body = fs.readFileSync(path.join(TEST, f), 'utf8');
    assert.ok(body.includes('assert'), `${f} contains no assertions`);
    assert.ok(!/test\.skip|test\.todo/.test(body), `${f} contains skipped or todo tests`);
  }
});

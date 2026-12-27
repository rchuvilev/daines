/**
 * The skill must be installable for BOTH Claude Code and Codex, and must not
 * document commands or flags that do not exist.
 *
 * A skill that drifts from the CLI is worse than no skill: the agent follows
 * it confidently and fails.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { COMMANDS, ARGUMENTS } from '../src/arguments.js';
import { ROLES } from '../src/paths.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SKILL = path.join(ROOT, 'skill', 'SKILL.md');
const INSTALL = path.join(ROOT, 'skill', 'install.sh');
const body = fs.readFileSync(SKILL, 'utf8');

// --- format both agents require ---

test('the skill has YAML frontmatter with name and description', () => {
  assert.match(body, /^---\n/, 'must open with frontmatter');
  const front = body.slice(0, body.indexOf('\n---', 4));
  assert.match(front, /\nname: daines/);
  assert.match(front, /\ndescription: .{40,}/, 'description must be substantial enough to trigger on');
});

test('the description states WHEN to use the skill, not just what it is', () => {
  const front = body.slice(0, body.indexOf('\n---', 4)).toLowerCase();
  assert.match(front, /use when|when you/, 'a description without triggers never fires');
});

// --- it must describe reality ---

test('every command named in the skill exists in the CLI', () => {
  const mentioned = [...body.matchAll(/^daines (\w[\w-]*)/gm)].map((m) => m[1]);
  const unknown = [...new Set(mentioned)].filter((c) => c !== '--help' && !COMMANDS[c]);
  assert.deepEqual(unknown, [], `skill documents commands that do not exist: ${unknown.join(', ')}`);
});

test('every flag named in the skill exists', () => {
  const globals = new Set(['project', 'agent', 'role', 'task', 'help']);
  const mentioned = [...body.matchAll(/--([a-z][a-zA-Z-]*)/g)].map((m) => m[1]);
  const unknown = [...new Set(mentioned)].filter((f) => !globals.has(f) && !ARGUMENTS[f] && f !== 'uninstall');
  assert.deepEqual(unknown, [], `skill documents flags that do not exist: ${unknown.join(', ')}`);
});

test('every role is covered', () => {
  for (const role of Object.values(ROLES)) {
    assert.match(body, new RegExp(`\\b${role}\\b`), `skill never mentions ${role}`);
  }
});

test('the rules that are enforced are stated', () => {
  const lower = body.toLowerCase();
  for (const topic of ['context', 'heartbeat', 'notes', 'reclaim', 'criteria']) {
    assert.ok(lower.includes(topic), `skill omits ${topic}`);
  }
  // The two rules an agent most often gets wrong.
  assert.match(lower, /rejection goes to the lead|comes back to \*\*you\*\*/,
    'the boss-to-lead rule must be explicit');
  assert.match(lower, /claim|exclusive/, 'exclusivity must be explicit');
});

// --- installs for both agents ---

function run(args, cwd, extraEnv = {}) {
  return spawnSync('sh', [INSTALL, ...args], {
    cwd, encoding: 'utf8', env: { ...process.env, ...extraEnv },
  });
}

test('installs for Claude Code into ~/.claude/skills/daines', (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'daines-claude-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));

  const res = run(['claude'], ROOT, { CLAUDE_SKILLS_DIR: path.join(home, 'skills') });
  assert.equal(res.status, 0, res.stderr);

  const installed = path.join(home, 'skills', 'daines', 'SKILL.md');
  assert.ok(fs.existsSync(installed), 'SKILL.md must land in the skills directory');
  assert.equal(fs.readFileSync(installed, 'utf8'), body, 'installed copy must match the source');
});

test('installs for Codex by appending to AGENTS.md', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'daines-codex-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const res = run(['codex', dir], ROOT);
  assert.equal(res.status, 0, res.stderr);

  const agents = fs.readFileSync(path.join(dir, 'AGENTS.md'), 'utf8');
  assert.match(agents, /<!-- daines:start -->/);
  assert.match(agents, /<!-- daines:end -->/);
  assert.match(agents, /daines watch/, 'the instructions themselves must be present');
});

test('installing for Codex twice does not duplicate the block', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'daines-codex2-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  run(['codex', dir], ROOT);
  run(['codex', dir], ROOT);

  const agents = fs.readFileSync(path.join(dir, 'AGENTS.md'), 'utf8');
  assert.equal((agents.match(/<!-- daines:start -->/g) || []).length, 1,
    'a second install must replace the block, not stack another copy');
});

test('a hand-written AGENTS.md survives installation', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'daines-codex3-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const existing = '# Our project rules\n\nAlways run the linter.\n';
  fs.writeFileSync(path.join(dir, 'AGENTS.md'), existing);
  run(['codex', dir], ROOT);

  const agents = fs.readFileSync(path.join(dir, 'AGENTS.md'), 'utf8');
  assert.match(agents, /Always run the linter/, 'existing content must not be destroyed');
  assert.match(agents, /daines watch/);
});

test('uninstall removes the Codex block but keeps the rest', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'daines-codex4-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  fs.writeFileSync(path.join(dir, 'AGENTS.md'), '# Keep me\n');
  run(['codex', dir], ROOT);
  const res = run(['--uninstall'], dir);
  assert.equal(res.status, 0, res.stderr);

  const agents = fs.readFileSync(path.join(dir, 'AGENTS.md'), 'utf8');
  assert.match(agents, /Keep me/);
  assert.ok(!agents.includes('daines watch'), 'the skill block must be gone');
});

test('an unknown target is refused with usage', () => {
  const res = run(['emacs'], ROOT);
  assert.equal(res.status, 2);
  assert.match(res.stderr, /usage/);
});

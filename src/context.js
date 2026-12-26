/**
 * The task directory is an ACCUMULATING CONTEXT ENVELOPE.
 *
 * Each agent that touches a task appends its own work folder:
 *
 *   <TaskId>/work/<timestamp>_<role>_<agentId>/
 *
 * Nothing upstream is ever rewritten, so a downstream agent receives the
 * original task plus every predecessor's output, in chronological order —
 * the timestamp prefix makes a plain directory listing the ordered trail.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { assertSafeSegment, ROLES } from './paths.js';
import { appendEvent } from './bus.js';

export const WORK_DIR = 'work';
export const CONTEXT_DIR = 'context';
const MANIFEST = 'work.json';

/**
 * Ownership is checked through a late binding rather than a top-level import:
 * ownership.js imports bus.js, bus.js is imported here, and a static import
 * would close that cycle. Registered by ownership.js on load.
 */
let ownershipChecker = null;
export function registerOwnershipChecker(fn) { ownershipChecker = fn; }
function assertOwnerLazy(project, taskId, agentId, env) {
  if (!ownershipChecker) return; // ownership module not loaded: nothing to enforce
  ownershipChecker(project, taskId, agentId, env);
}

/**
 * Compact sortable timestamp: YYYYMMDDTHHMMSSmmm.
 * Lexicographic order equals chronological order, which is what makes the
 * accumulated context readable with a bare `ls`.
 */
export function stamp(date = new Date()) {
  const iso = date.toISOString(); // 2026-12-26T19:54:33.419Z
  return iso.slice(0, 19).replace(/[-:]/g, '') + iso.slice(20, 23);
}

/**
 * Build the folder name for one agent's contribution.
 * Role and agent are validated because they become a path segment.
 */
export function workFolderName({ role, agentId, at = new Date(), suffix = null, label = null }) {
  if (!Object.values(ROLES).includes(role)) {
    throw new TypeError(`unknown role: ${role} (expected one of ${Object.values(ROLES).join(', ')})`);
  }
  assertSafeSegment(agentId, 'agentId');
  if (/_/.test(agentId)) {
    throw new TypeError(`agentId must not contain "_": it separates the name fields (got ${agentId})`);
  }
  // An optional label keeps a rolled-up contribution traceable to its source
  // subtask; without it, merged results are unattributable in the parent.
  let base = `${stamp(at)}_${role}_${agentId}`;
  if (label) {
    assertSafeSegment(label, 'label');
    base += `-${String(label).replace(/_/g, '-')}`;
  }
  return suffix ? `${base}_${suffix}` : base;
}

/** Parse a work folder name back into its parts. Returns null if it does not match. */
export function parseWorkFolder(name) {
  const m = /^(\d{8}T\d{6}\d{3})_([A-Za-z]+)_([^_]+)(?:_([0-9a-f]{4}))?$/.exec(name);
  if (!m) return null;
  const [, ts, role, agentId, suffix] = m;
  const iso = `${ts.slice(0, 4)}-${ts.slice(4, 6)}-${ts.slice(6, 8)}T${ts.slice(9, 11)}:${ts.slice(11, 13)}:${ts.slice(13, 15)}.${ts.slice(15, 18)}Z`;
  return { stamp: ts, at: iso, role, agentId, suffix: suffix ?? null, name };
}

/**
 * Create this agent's work folder inside the task and return its path.
 *
 * Built in a staging dir and renamed into place, so a reader never observes a
 * half-written contribution. On a same-millisecond collision a short random
 * suffix is appended rather than merging two agents' results together.
 */
export function openWork(taskDirPath, { role, agentId, at = new Date(), summary = '', inputs = [], project = null, taskId = null, label = null, env = process.env }) {
  // Enrichment is a form of processing, so it is gated by ownership too:
  // moving a task is not the only way to touch it. The check is opt-in via
  // project+taskId because a Lead composes tasks in in/ before any holder
  // exists, and that staging must stay permitted.
  if (project && taskId) {
    assertOwnerLazy(project, taskId, agentId, env);
  }
  const workRoot = path.join(taskDirPath, WORK_DIR);
  fs.mkdirSync(workRoot, { recursive: true });

  let name = workFolderName({ role, agentId, at, label });
  let dest = path.join(workRoot, name);
  const staging = path.join(taskDirPath, `.work-staging-${process.pid}-${crypto.randomBytes(4).toString('hex')}`);
  fs.mkdirSync(staging, { recursive: true });

  fs.writeFileSync(
    path.join(staging, MANIFEST),
    JSON.stringify({ role, agentId, startedAt: new Date(at).toISOString(), summary, inputs, files: [] }, null, 2),
  );

  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      fs.renameSync(staging, dest);
      return { dir: dest, name: path.basename(dest) };
    } catch (e) {
      if (e.code !== 'ENOTEMPTY' && e.code !== 'EEXIST') {
        fs.rmSync(staging, { recursive: true, force: true });
        throw e;
      }
      // Same role+agent+millisecond: disambiguate instead of clobbering.
      name = workFolderName({ role, agentId, at, label, suffix: crypto.randomBytes(2).toString('hex') });
      dest = path.join(workRoot, name);
    }
  }
  fs.rmSync(staging, { recursive: true, force: true });
  throw new Error(`could not create a unique work folder for ${role}/${agentId}`);
}

/** Write a result file into an agent's work folder and record it in the manifest. */
export function addResult(workDirPath, filename, content) {
  assertSafeSegment(filename, 'filename');
  fs.writeFileSync(path.join(workDirPath, filename), content);
  const manifestPath = path.join(workDirPath, MANIFEST);
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  if (!manifest.files.includes(filename)) manifest.files.push(filename);
  const tmp = path.join(workDirPath, `.tmp-${crypto.randomBytes(4).toString('hex')}`);
  fs.writeFileSync(tmp, JSON.stringify(manifest, null, 2));
  fs.renameSync(tmp, manifestPath);
  return path.join(workDirPath, filename);
}

/** Seal a contribution: record the outcome and stop further writes being expected. */
export function closeWork(workDirPath, { summary = '', outcome = 'completed' } = {}) {
  const manifestPath = path.join(workDirPath, MANIFEST);
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const updated = { ...manifest, summary: summary || manifest.summary, outcome, finishedAt: new Date().toISOString() };
  const tmp = path.join(workDirPath, `.tmp-${crypto.randomBytes(4).toString('hex')}`);
  fs.writeFileSync(tmp, JSON.stringify(updated, null, 2));
  fs.renameSync(tmp, manifestPath);
  return updated;
}

/**
 * The accumulated context a downstream agent receives: every prior
 * contribution in chronological order.
 */
export function readContext(taskDirPath) {
  const workRoot = path.join(taskDirPath, WORK_DIR);
  const contributions = [];
  if (fs.existsSync(workRoot)) {
    for (const name of fs.readdirSync(workRoot).sort()) {
      if (name.startsWith('.')) continue;
      const dir = path.join(workRoot, name);
      if (!fs.statSync(dir).isDirectory()) continue;
      const parsed = parseWorkFolder(name);
      const manifestPath = path.join(dir, MANIFEST);
      const manifest = fs.existsSync(manifestPath) ? JSON.parse(fs.readFileSync(manifestPath, 'utf8')) : null;
      const files = fs.readdirSync(dir).filter((f) => f !== MANIFEST && !f.startsWith('.'));
      contributions.push({ name, dir, role: parsed?.role ?? null, agentId: parsed?.agentId ?? null, at: parsed?.at ?? null, manifest, files });
    }
  }
  const originalDir = path.join(taskDirPath, CONTEXT_DIR);
  const original = fs.existsSync(originalDir)
    ? fs.readdirSync(originalDir).filter((f) => !f.startsWith('.'))
    : [];
  return { original, originalDir, contributions, latest: contributions.at(-1) ?? null };
}

/** A compact brief for the next agent: what exists, who produced it, in order. */
export function contextBrief(taskDirPath) {
  const ctx = readContext(taskDirPath);
  const lines = [];
  if (ctx.original.length) lines.push(`original context: ${ctx.original.join(', ')}`);
  for (const c of ctx.contributions) {
    const summary = c.manifest?.summary ? ` — ${c.manifest.summary}` : '';
    const outcome = c.manifest?.outcome ? ` [${c.manifest.outcome}]` : '';
    lines.push(`${c.at ?? '?'} ${c.role ?? '?'}/${c.agentId ?? '?'}${outcome}: ${c.files.join(', ') || '(no files)'}${summary}`);
  }
  return lines.join('\n');
}

/**
 * Record a contribution in the task journal too, so the immutable history and
 * the work folders agree on who produced what.
 */
export function recordWork(taskDirPath, { role, agentId, workName, summary = '', files = [] }) {
  return appendEvent(taskDirPath, {
    type: 'work', by: agentId, role, work: workName, summary, files,
  });
}

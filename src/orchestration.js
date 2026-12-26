/**
 * Lead orchestration: decomposing a task into subtasks, tracking dependencies,
 * and rolling the results back up into the parent.
 *
 * The parent/child link lives in task.json on the CHILD (`parent`) and is
 * rebuilt by scanning, rather than stored as a mutable list on the parent.
 * A list would need updating from two places and could disagree with reality;
 * scanning cannot drift.
 */
import fs from 'node:fs';
import path from 'node:path';
import { STAGES, ROLES, assertSafeSegment, projectDir, archiveDir } from './paths.js';
import { createTask, locate, appendEvent, list } from './bus.js';
import { openWork, addResult, closeWork, readContext, CONTEXT_DIR } from './context.js';

export class DependencyError extends Error {
  constructor(message) {
    super(message);
    this.name = 'DependencyError';
    this.code = 'E_DEPENDENCY';
  }
}

const TASK_FILE = 'task.json';

function readTaskFile(dir) {
  const file = path.join(dir, TASK_FILE);
  if (!fs.existsSync(file)) return null;
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

/** Detect a cycle among the subtasks being created, before anything is written. */
function assertNoCycles(specs) {
  const graph = new Map(specs.map((s) => [s.id, s.dependsOn ?? []]));
  const WHITE = 0, GREY = 1, BLACK = 2;
  const colour = new Map([...graph.keys()].map((k) => [k, WHITE]));

  const visit = (node, trail) => {
    if (colour.get(node) === BLACK) return;
    if (colour.get(node) === GREY) {
      throw new DependencyError(`dependency cycle: ${[...trail, node].join(' -> ')}`);
    }
    colour.set(node, GREY);
    for (const dep of graph.get(node) ?? []) {
      if (dep === node) throw new DependencyError(`subtask ${node} cannot depend on itself (cycle)`);
      if (graph.has(dep)) visit(dep, [...trail, node]);
    }
    colour.set(node, BLACK);
  };
  for (const node of graph.keys()) visit(node, []);
}

/**
 * Split a parent task into subtasks placed in in/.
 * Dependencies may reference siblings in the same batch or existing tasks.
 */
export function decompose(project, parentId, specs, { by = 'lead1', role = ROLES.LEAD, inheritContext = false } = {}, env = process.env) {
  if (role !== ROLES.LEAD) {
    throw new Error(`only a Lead may decompose a task; ${by} acted as ${role}`);
  }
  assertSafeSegment(parentId, 'parentId');
  const parent = locate(project, parentId, env);
  if (!parent) throw new Error(`parent task not found: ${parentId}`);
  if (!Array.isArray(specs) || specs.length === 0) {
    throw new TypeError('decompose requires a non-empty list of subtask specs');
  }

  const batchIds = new Set(specs.map((s) => s.id));
  for (const spec of specs) {
    for (const dep of spec.dependsOn ?? []) {
      // A dependency must be resolvable now: a sibling, or a task that exists.
      if (!batchIds.has(dep) && !locate(project, dep, env)) {
        throw new DependencyError(`subtask ${spec.id} depends on unknown task: ${dep}`);
      }
    }
  }
  assertNoCycles(specs);

  const parentCtx = inheritContext ? readContext(parent.dir) : null;

  const created = [];
  for (const spec of specs) {
    const context = {};
    if (parentCtx) {
      for (const name of parentCtx.original) {
        context[name] = fs.readFileSync(path.join(parentCtx.originalDir, name));
      }
    }
    const { taskId, dir } = createTask(project, {
      id: spec.id,
      title: spec.title ?? spec.id,
      description: spec.description ?? '',
      createdBy: by,
      acceptance: spec.acceptance ?? [],
      context,
    }, env);

    // Record the link on the child; scanning rebuilds the parent's view.
    const file = path.join(dir, TASK_FILE);
    const task = JSON.parse(fs.readFileSync(file, 'utf8'));
    task.parent = parentId;
    task.dependsOn = spec.dependsOn ?? [];
    fs.writeFileSync(file, JSON.stringify(task, null, 2));

    appendEvent(dir, { type: 'subtask', by, role, parent: parentId, dependsOn: task.dependsOn });
    created.push({ taskId, dir, parent: parentId, dependsOn: task.dependsOn });
  }

  appendEvent(parent.dir, { type: 'decomposed', by, role, subtasks: created.map((c) => c.taskId) });
  return created;
}

/** Every task in the project, with its location — the basis for scanning. */
function allTasks(project, env = process.env) {
  const out = [];
  for (const stage of [STAGES.IN, STAGES.OUT, STAGES.PENDING, STAGES.PROGRESS, STAGES.AUDITING]) {
    for (const entry of list(project, stage, null, env)) out.push(entry);
  }
  for (const entry of list(project, STAGES.ARCHIVED, null, env)) out.push(entry);
  return out;
}

export function parentOf(project, taskId, env = process.env) {
  const found = locate(project, taskId, env);
  if (!found) return null;
  return readTaskFile(found.dir)?.parent ?? null;
}

export function dependenciesOf(project, taskId, env = process.env) {
  const found = locate(project, taskId, env);
  if (!found) return [];
  return readTaskFile(found.dir)?.dependsOn ?? [];
}

export function subtasksOf(project, parentId, env = process.env) {
  return allTasks(project, env)
    .map((entry) => ({ entry, task: readTaskFile(entry.dir) }))
    .filter(({ task }) => task?.parent === parentId)
    .map(({ entry, task }) => ({
      taskId: entry.taskId,
      stage: entry.stage,
      outcome: entry.outcome ?? null,
      agent: entry.agent ?? null,
      dir: entry.dir,
      dependsOn: task.dependsOn ?? [],
    }));
}

/** A dependency counts as satisfied only when accepted — cancelled does not. */
export function isSatisfied(project, taskId, env = process.env) {
  const found = locate(project, taskId, env);
  if (!found) return false;
  return found.stage === STAGES.ARCHIVED && found.outcome === 'done';
}

export function blockingReasons(project, taskId, env = process.env) {
  return dependenciesOf(project, taskId, env).filter((dep) => !isSatisfied(project, dep, env));
}

export function isBlocked(project, taskId, env = process.env) {
  return blockingReasons(project, taskId, env).length > 0;
}

/** Subtasks whose dependencies are all satisfied and which are not yet resolved. */
export function readySubtasks(project, parentId, env = process.env) {
  return subtasksOf(project, parentId, env).filter(
    (s) => s.stage !== STAGES.ARCHIVED && !isBlocked(project, s.taskId, env),
  );
}

/**
 * Progress across a parent's subtasks.
 * `gather` folds each accepted subtask's results into the parent as a work
 * contribution, so the parent carries the combined output.
 */
export function rollup(project, parentId, env = process.env, { gather = false, by = 'lead1' } = {}) {
  const subs = subtasksOf(project, parentId, env);
  const done = subs.filter((s) => s.stage === STAGES.ARCHIVED && s.outcome === 'done');
  const canceled = subs.filter((s) => s.stage === STAGES.ARCHIVED && s.outcome === 'canceled');
  const outstanding = subs.filter((s) => s.stage !== STAGES.ARCHIVED);
  const blocked = subs.filter((s) => isBlocked(project, s.taskId, env));

  if (gather && subs.length > 0 && outstanding.length === 0) {
    const parent = locate(project, parentId, env);
    if (parent) {
      for (const sub of done) {
        const subCtx = readContext(sub.dir);
        const w = openWork(parent.dir, {
          role: ROLES.LEAD, agentId: by,
          summary: `rolled up subtask ${sub.taskId}`,
          inputs: [sub.taskId],
          label: sub.taskId,
        });
        // Name the files so their origin survives the merge.
        for (const contribution of subCtx.contributions) {
          for (const file of contribution.files) {
            addResult(w.dir, `${sub.taskId}__${file}`, fs.readFileSync(path.join(contribution.dir, file)));
          }
        }
        closeWork(w.dir, { outcome: 'completed', summary: `subtask ${sub.taskId} results` });
      }
      appendEvent(parent.dir, { type: 'rolledup', by, role: ROLES.LEAD, subtasks: done.map((d) => d.taskId) });
    }
  }

  return {
    parentId,
    hasSubtasks: subs.length > 0,
    total: subs.length,
    done: done.length,
    canceled: canceled.length,
    outstanding: outstanding.length,
    blocked: blocked.length,
    // A leaf task is NOT complete merely for lacking children.
    complete: subs.length > 0 && outstanding.length === 0,
    subtasks: subs,
  };
}

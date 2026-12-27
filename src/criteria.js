/**
 * Acceptance criteria — the Manager's responsibility.
 *
 * Criteria were previously write-once, set at task creation and never
 * editable, which left the Manager role claiming a job it could not do.
 *
 * They live in task.json so they travel with the task through every stage:
 * the auditor must be able to see what it is auditing against, and the Lead
 * must be able to name which of them went unverified when the Boss rejects.
 * Every change is journalled, so "who demanded this, and when" survives.
 */
import fs from 'node:fs';
import path from 'node:path';
import { ROLES, assertSafeSegment } from './paths.js';
import { locate, appendEvent } from './bus.js';

const TASK_FILE = 'task.json';

function taskFile(project, taskId, env) {
  assertSafeSegment(taskId, 'taskId');
  const found = locate(project, taskId, env);
  if (!found) throw new Error(`task not found: ${taskId}`);
  return { found, file: path.join(found.dir, TASK_FILE) };
}

function readTask(file) {
  if (!fs.existsSync(file)) throw new Error(`task file missing: ${file}`);
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

/** Write task.json atomically so a reader never sees a half-written list. */
function writeTask(file, task) {
  const tmp = path.join(path.dirname(file), `.tmp-task-${process.pid}-${Date.now()}`);
  fs.writeFileSync(tmp, JSON.stringify(task, null, 2));
  fs.renameSync(tmp, file);
}

function normalise(criterion) {
  if (typeof criterion !== 'string' || criterion.trim() === '') {
    throw new TypeError('a criterion must not be empty');
  }
  return criterion.trim();
}

/**
 * The acceptance criteria currently attached to a task.
 * @returns {string[]}
 */
export function readCriteria(project, taskId, env = process.env) {
  const { file } = taskFile(project, taskId, env);
  return readTask(file).acceptance ?? [];
}

/**
 * Add one criterion. Duplicates are ignored rather than stacked.
 * @returns {string[]} the resulting list
 */
export function addCriterion(project, taskId, criterion, { by = 'manager', notes = '' } = {}, env = process.env) {
  const value = normalise(criterion);
  const { found, file } = taskFile(project, taskId, env);
  const task = readTask(file);
  const acceptance = task.acceptance ?? [];

  if (!acceptance.includes(value)) {
    acceptance.push(value);
    writeTask(file, { ...task, acceptance });
    appendEvent(found.dir, {
      type: 'criterion-added', by, role: ROLES.MANAGER,
      criterion: value, notes: notes || undefined,
    });
  }
  return acceptance;
}

/**
 * Remove one criterion.
 * @returns {boolean} whether it was present
 */
export function removeCriterion(project, taskId, criterion, { by = 'manager', notes = '' } = {}, env = process.env) {
  const value = normalise(criterion);
  const { found, file } = taskFile(project, taskId, env);
  const task = readTask(file);
  const acceptance = task.acceptance ?? [];
  const index = acceptance.indexOf(value);
  if (index === -1) return false;

  acceptance.splice(index, 1);
  writeTask(file, { ...task, acceptance });
  appendEvent(found.dir, {
    type: 'criterion-removed', by, role: ROLES.MANAGER,
    criterion: value, notes: notes || undefined,
  });
  return true;
}

/**
 * Replace the whole list in one go.
 * @returns {string[]}
 */
export function setCriteria(project, taskId, criteria, { by = 'manager', notes = '' } = {}, env = process.env) {
  if (!Array.isArray(criteria)) throw new TypeError('criteria must be an array');
  const values = criteria.map(normalise);
  const { found, file } = taskFile(project, taskId, env);
  const task = readTask(file);

  writeTask(file, { ...task, acceptance: values });
  appendEvent(found.dir, {
    type: 'criteria-set', by, role: ROLES.MANAGER,
    criteria: values, notes: notes || undefined,
  });
  return values;
}

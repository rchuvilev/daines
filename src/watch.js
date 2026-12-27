/**
 * Waiting for work.
 *
 * An agent should sleep until a task arrives rather than spin on `list`.
 * This uses fs.watch from the standard library — no dependency and no
 * alternative runtime is required.
 *
 * Design follows what was measured on this storage:
 *   - a 50-task burst delivered 50/50 distinct events, so events are accurate
 *     when they arrive;
 *   - fs.watch throws ENOENT on a directory that does not exist yet, and an
 *     agent's inbox does not exist before its first assignment;
 *   - watchers survive their directory being emptied.
 *
 * So: the POLL is the source of truth and always runs; events merely wake it
 * early. A missed or unsupported event costs latency, never correctness.
 */
import fs from 'node:fs';
import path from 'node:path';
import { STAGES, projectDir, assertSafeSegment } from './paths.js';
import { list } from './bus.js';

/** Default gap between polls when nothing wakes us. */
export const DEFAULT_INTERVAL_MS = 1000;

/**
 * Tasks currently waiting in an agent's inbox.
 * A missing inbox is an empty inbox, not an error.
 *
 * @param {string} project
 * @param {string} agent
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {{taskId: string, stage: string, agent: string, dir: string}[]}
 */
export function pollInbox(project, agent, env = process.env) {
  assertSafeSegment(agent, 'agent');
  return list(project, STAGES.PENDING, agent, env);
}

/**
 * Watch an inbox and call back once per newly arrived task.
 *
 * @param {string} project
 * @param {string} agent
 * @param {(task: {taskId: string, dir: string}) => void} onTask
 * @param {{intervalMs?: number, useEvents?: boolean}} [options]
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {() => void} stop function; safe to call more than once
 */
export function watchInbox(project, agent, onTask, { intervalMs = DEFAULT_INTERVAL_MS, useEvents = true } = {}, env = process.env) {
  assertSafeSegment(agent, 'agent');

  const announced = new Set();
  let stopped = false;
  let watcher = null;
  let timer = null;
  let scanning = false;

  const scan = () => {
    if (stopped || scanning) return;
    scanning = true;
    try {
      for (const task of pollInbox(project, agent, env)) {
        if (announced.has(task.taskId)) continue;
        announced.add(task.taskId);
        try {
          onTask(task);
        } catch {
          // A broken handler must not take the watcher down with it; the
          // agent keeps receiving later arrivals.
        }
      }
    } catch {
      // The project tree may not exist yet. Try again next tick.
    } finally {
      scanning = false;
    }
  };

  // Watch the PENDING root, not the agent's own directory: the latter may not
  // exist yet, and fs.watch throws ENOENT on a missing path.
  const attach = () => {
    if (!useEvents || stopped || watcher) return;
    const pendingRoot = path.join(projectDir(project, env), STAGES.PENDING);
    if (!fs.existsSync(pendingRoot)) return;
    try {
      watcher = fs.watch(pendingRoot, { recursive: true }, () => scan());
      watcher.on?.('error', () => { try { watcher?.close(); } catch {} watcher = null; });
    } catch {
      watcher = null; // recursive watch unsupported here: polling still covers us
    }
  };

  scan();
  attach();

  timer = setInterval(() => { attach(); scan(); }, intervalMs);
  // Never hold the process open on our account.
  timer.unref?.();

  return function stop() {
    if (stopped) return;
    stopped = true;
    if (timer) { clearInterval(timer); timer = null; }
    if (watcher) { try { watcher.close(); } catch {} watcher = null; }
  };
}

/**
 * Resolve with the first task waiting for an agent, or null on timeout/abort.
 *
 * @param {string} project
 * @param {string} agent
 * @param {{timeoutMs?: number, intervalMs?: number, useEvents?: boolean, signal?: AbortSignal}} [options]
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {Promise<{taskId: string, dir: string}|null>}
 */
export function waitForTask(project, agent, { timeoutMs = 30000, intervalMs = 200, useEvents = true, signal } = {}, env = process.env) {
  return new Promise((resolve) => {
    let settled = false;
    let stop = () => {};
    let timer = null;

    const finish = (value) => {
      if (settled) return;
      settled = true;
      stop();
      if (timer) clearTimeout(timer);
      signal?.removeEventListener?.('abort', onAbort);
      resolve(value);
    };

    function onAbort() { finish(null); }

    if (signal?.aborted) { resolve(null); return; }
    signal?.addEventListener?.('abort', onAbort, { once: true });

    stop = watchInbox(project, agent, (task) => finish(task), { intervalMs, useEvents }, env);

    if (timeoutMs > 0 && timeoutMs !== Infinity) {
      timer = setTimeout(() => finish(null), timeoutMs);
      timer.unref?.();
    }
  });
}

/**
 * Child process used by the exclusivity tests.
 *
 * Runs in a separate OS process so contention is real: in-process tests
 * cannot prove a filesystem race is impossible.
 */
import { claim } from '../../src/ownership.js';
import { openWork, addResult, closeWork } from '../../src/context.js';
import { ROLES } from '../../src/paths.js';

const agent = process.env.RACER_AGENT;
const project = process.env.RACER_PROJECT ?? 'P';
const count = Number(process.env.RACER_TASKS ?? '1');
const mode = process.env.RACER_MODE ?? 'claim';
const env = process.env;

const won = [];
const errors = [];

for (let i = 0; i < count; i++) {
  const taskId = count === 1 && mode === 'enrich' ? 'enrich-1' : `t-${i}`;
  try {
    // The inbox is shared, so every racer attempts the same tasks.
    const handle = claim(project, taskId, agent, env, { fromAgent: 'shared' });
    won.push(taskId);

    if (mode === 'enrich') {
      const w = openWork(handle.dir, { role: ROLES.EXECUTOR, agentId: agent, project, taskId, env });
      addResult(w.dir, 'out.txt', `written by ${agent}`);
      closeWork(w.dir, { outcome: 'completed' });
    }
  } catch (e) {
    errors.push(e.code ?? e.message);
  }
}

process.send({ agent, won, errors });
process.exit(0);

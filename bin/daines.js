#!/usr/bin/env node
/**
 * daines CLI — a thin shell over doCommand(as(agent, role, taskId), ...).
 *
 * Every accepted flag comes from src/arguments.js, so the help text and the
 * parser cannot disagree: both read the same dictionaries.
 *
 *   daines --project Web --agent alice --role Executor --task t1 start
 *   daines --project Web --agent qa1 --role Auditor --task t1 bounce --to alice --notes "no tests"
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { doCommand, parseFlags } from '../src/command.js';
import { as } from '../src/roles.js';
import { COMMANDS, usage, isKnownCommand, commandsForRole } from '../src/arguments.js';
import { ROLES } from '../src/paths.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const GLOBAL = ['project', 'agent', 'role', 'task'];

function help() {
  const lines = ['daines — filesystem bus for coordinating agents', '',
    'Usage: daines --project <P> --agent <A> --role <R> [--task <T>] <command> [flags]', '',
    'Global flags:',
    '  --project <name>   project on the bus (or DAINES_PROJECT)',
    '  --agent <id>       who is acting (or DAINES_AGENT)',
    '  --role <role>      ' + Object.values(ROLES).join(' | ') + '  (or DAINES_ROLE)',
    '  --task <id>        task to act on', '',
    'Setup:',
    '  skill [claude|codex [dir]|--uninstall]   install these instructions for an agent',
    '', 'Commands:'];
  for (const [name, spec] of Object.entries(COMMANDS)) {
    lines.push(`  ${name.padEnd(9)} ${spec.describe}`);
    lines.push(`  ${''.padEnd(9)} ${usage(name)}`);
  }
  return lines.join('\n');
}

function splitArgv(argv) {
  const global = {};
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    let name = token.startsWith('--') ? token.slice(2) : null;
    let value = null;
    if (name) {
      const eq = name.indexOf('=');
      if (eq !== -1) { value = name.slice(eq + 1); name = name.slice(0, eq); }
    }
    if (name && GLOBAL.includes(name)) {
      if (value === null) { value = argv[++i]; }
      if (value === undefined) { throw new Error(`--${name} needs a value`); }
      global[name] = value;
      continue;
    }
    rest.push(token);
  }
  return { global, rest };
}

function main(argv) {
  if (argv.length === 0 || argv.includes('--help') || argv.includes('-h')) {
    console.log(help());
    return 0;
  }

  // `skill` is handled before the bus commands: it needs no project, agent or
  // role, and it is how an agent installed via npx gets its own instructions.
  if (argv[0] === 'skill') return installSkill(argv.slice(1));

  const { global, rest } = splitArgv(argv);
  const command = rest.find((t) => !t.startsWith('--'));
  if (!command) {
    console.error('no command given\n');
    console.error(help());
    return 2;
  }
  if (!isKnownCommand(command)) {
    console.error(`unknown command: ${command}`);
    console.error(`commands: ${Object.keys(COMMANDS).join(', ')}`);
    return 2;
  }

  const project = global.project ?? process.env.DAINES_PROJECT;
  const agent = global.agent ?? process.env.DAINES_AGENT;
  const role = global.role ?? process.env.DAINES_ROLE;
  const task = global.task ?? process.env.DAINES_TASK ?? null;

  for (const [label, value] of [['--project', project], ['--agent', agent], ['--role', role]]) {
    if (!value) { console.error(`${label} is required`); return 2; }
  }
  if (!Object.values(ROLES).includes(role)) {
    console.error(`unknown role: ${role} (expected ${Object.values(ROLES).join(', ')})`);
    return 2;
  }

  const flagArgv = rest.filter((t) => t !== command);
  const flags = parseFlags(command, flagArgv);

  // `watch` is the one command that blocks: the library exposes a peek, and
  // the waiting belongs here so no library call starts timers on its own.
  if (command === 'watch') {
    const timeoutMs = flags.timeout === undefined ? 0 : Number(flags.timeout);
    if (Number.isNaN(timeoutMs)) { console.error('--timeout must be a number of milliseconds'); return 2; }
    return waitAndPrint(project, agent, timeoutMs).then(exitNow);
  }

  const result = doCommand(as(agent, role, task), command, flags, { project });

  console.log(JSON.stringify(result.data ?? result, null, 2));
  return 0;
}

/**
 * Install the bundled skill for Claude Code and/or Codex.
 * Delegates to skill/install.sh, which ships in the package, so `npx daines
 * skill` works from an install with no repository checkout.
 */
function installSkill(args) {
  const script = path.join(HERE, '..', 'skill', 'install.sh');
  if (!fs.existsSync(script)) {
    console.error('the skill is not present in this installation');
    return 1;
  }
  const res = spawnSync('sh', [script, ...args], { stdio: 'inherit' });
  return res.status ?? 1;
}

/** Block until a task arrives, print it, and exit 0; exit 3 on timeout. */
async function waitAndPrint(project, agent, timeoutMs) {
  const { waitForTask } = await import('../src/watch.js');
  const found = await waitForTask(project, agent, {
    timeoutMs: timeoutMs > 0 ? timeoutMs : Infinity,
  });
  if (!found) {
    console.error(`no task for ${agent} within ${timeoutMs}ms`);
    return 3;
  }
  console.log(JSON.stringify(found, null, 2));
  return 0;
}

/**
 * Exit without waiting for the event loop to drain.
 *
 * Measured: `waitForTask` resolves and tidies up its own watcher, but an
 * fs.watch handle on this platform can still hold the loop open after close(),
 * leaving the CLI running forever with its output already printed. A library
 * must not call process.exit — a CLI is exactly where it belongs.
 */
function exitNow(code) {
  process.exitCode = code;
  process.exit(code);
}

try {
  // main() returns a promise only for `watch`; await covers both shapes.
  process.exitCode = await main(process.argv.slice(2));
} catch (error) {
  console.error(`${error.name ?? 'Error'}: ${error.message}`);
  // Some errors already embed the usage line; printing it again is noise.
  if ((error.code === 'E_UNKNOWN_FLAG' || error.code === 'E_COMMAND')
      && !error.message.includes('daines ')) {
    const cmd = process.argv.slice(2).find((t) => !t.startsWith('--') && isKnownCommand(t));
    if (cmd) console.error(`\n  ${usage(cmd)}`);
  }
  process.exitCode = 1;
}

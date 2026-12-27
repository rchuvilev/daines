# daines

A **filesystem bus for coordinating agents**. Tasks move through directories;
the directory a task sits in *is* its state. No database, no daemon, no
dependencies — an agent joins the bus with `cd`.

Think email + Trello: an append-only trail of who did what (email), and a
board where position means status (Trello).

## Install

```bash
npx daines --help                 # no install needed
npm install -g daines             # or install the command
```

## For agents: install the skill

An agent does not need the JS API — it needs the convention plus a few shell
commands. One `SKILL.md` covers both agents; only the placement differs.

```bash
npx daines skill              # every agent detected
npx daines skill claude       # → ~/.claude/skills/daines/SKILL.md
npx daines skill codex .      # → ./AGENTS.md
npx daines skill --uninstall
```

The Codex path appends between `<!-- daines:start/end -->` markers, so a
hand-written `AGENTS.md` survives and re-installing **replaces** the block
rather than stacking another copy.

An Executor's whole job is then four commands:

```sh
daines watch                           # block until work arrives
daines next                            # claim it, exclusively
daines context --task <id>             # read what came before
daines submit --task <id> --to qa1     # hand it on
```

Tests parse the skill and fail if it names a command or flag the CLI does not
have: a skill that disagrees with the tool is worse than none, because the
agent follows it confidently and fails.

### Why not an MCP server

Measured: the MCP SDK pulls **95 packages / 28.5 MB**, against this project's
zero dependencies. More importantly it solves a different problem — MCP bridges
*one agent to one tool*, while daines coordinates *many agents over shared
state*. That coordination already happens in the filesystem through atomic
rename; three agents claiming from one queue concurrently need no server at
all. Putting an HTTP server in front would add a single point of failure to a
design that deliberately has none.

## Why the filesystem

Because the guarantees were measured, not assumed. On this storage, with
6 processes racing for 120 populated task directories:

| Property | Result |
|---|---|
| Atomic directory rename as a claim | **120/120, zero double-claims** |
| Task payload survives the move | **120 intact, 0 damaged** |
| Rename onto an occupied name | **refused (`ENOTEMPTY`)** |
| `O_EXCL` file create | 200/200 single winners |

The negative control matters: dropping `O_EXCL` yields 1200 claims for 200
slots, so the probe detects broken locking. A rename is the lock.

## Layout

```
~/.daines/<Project>/
  in/                           unsorted; Lead orchestrates from here
  pending/<Agent>/<TaskId>/     agent inbox: fresh assignment OR rework
  progress/<Agent>/<TaskId>/    actively being worked — exclusive
  auditing/<Auditor>/<TaskId>/  QA / acceptance check
  out/                          awaiting the Boss
  archived/done|canceled/       terminal, with reasoning
```

Inside a task:

```
<TaskId>/
  task.json      id, title, acceptance criteria, parent, dependsOn
  context/       original inputs
  events/        0001-created.json, 0002-assigned.json, …  append-only
  work/          <timestamp>_<role>_<agentId>/  one folder per contributor
  lease.json     present only while held
```

**Directory = current state. `events/` = history. When they disagree, the
journal wins** — a crash mid-move can misplace a task, but it cannot erase why.

## Exclusivity

A task is processed and enriched by **at most one agent**. This is not a flag
somebody must remember to check: ownership *is* the location, and taking it is
a single atomic rename.

```js
const handle = claim('Proj', 'task-1', 'alice', env);  // pending → progress
```

A loser gets `UnavailableError` ("another agent claimed it first") instead of
silently working on someone else's task. Enrichment is gated too — a bystander
calling `openWork()` on a task it does not hold is refused.

Proven across **separate OS processes**: 5 agents race for 40 tasks from one
shared inbox → exactly 40 claims, 0 duplicates. Swapping the atomic rename for
a copy breaks exactly those tests.

## Roles are constraints, not actors

`as(agent, role, taskId)` is a **pure function**. It derives the legal moves
from the transition table and returns a frozen binding exposing only those.

```js
const exec = as('alice', ROLES.EXECUTOR, 'task-1').at(STAGES.PROGRESS);
exec.submit({ to: 'qa1' });   // → an inert plan value
exec.accept;                  // undefined — an Executor cannot accept
```

An illegal move is **absent**, not rejected at runtime. `explain()` turns that
bare `undefined` into a sentence: *"accept() belongs to Boss, not Executor"*.

| Role | Can |
|---|---|
| Lead | assign, reaudit, cancel |
| Manager | requirements & acceptance criteria (no stage moves) |
| Executor | start, submit |
| Auditor | pass, bounce |
| Boss | accept, reject, cancel |

## Running commands

`doCommand` takes a binding, a verb, and flags. The binding carries the
authority — the command never decides who may act.

```js
import { doCommand } from 'daines/src/command.js';
import { as } from 'daines/src/roles.js';
import { ROLES } from 'daines/src/paths.js';

const opts = { project: 'Web' };

doCommand(as('lead1', ROLES.LEAD,     't1'), 'assign', { to: 'alice' }, opts);
doCommand(as('alice', ROLES.EXECUTOR, 't1'), 'start',  {},              opts);
doCommand(as('alice', ROLES.EXECUTOR, 't1'), 'submit', { to: 'qa1' },   opts);
doCommand(as('qa1',   ROLES.AUDITOR,  't1'), 'bounce',
  { to: 'alice', notes: 'no tests' }, opts);
```

A role without the capability is refused **by the binding**, and the error
names who may do it instead:

```
Executor cannot run "assign" from in/: assign() belongs to Lead, not Executor
```

### Argument dictionaries

Every permissible flag lives in [`src/arguments.js`](src/arguments.js) as
frozen object dictionaries. The parser has **no list of its own**, so the
accepted flags, the required-flag checks and the generated usage lines cannot
drift apart.

```js
ARGUMENTS.requirements  // { type: 'list', describe: '…' }
COMMANDS.reaudit        // { role: 'Lead', allowed: [...], required: [...] }
usage('reaudit')        // daines reaudit --to <agent> --notes <text> --requirements <requirement>
```

Required flags appear bare in the usage line, optional ones in brackets —
generated from the same table the parser enforces.

### CLI

```bash
daines --project Web --agent alice --role Executor --task t1 start
daines --project Web --agent qa1 --role Auditor --task t1 \
       bounce --to alice --notes "missing tests"
```

Global flags fall back to `DAINES_PROJECT`, `DAINES_AGENT`, `DAINES_ROLE`,
`DAINES_TASK`. Repeat a list flag to pass several values:

```bash
daines … reaudit --to qa1 --notes "boss rejected" \
  --requirements "p95 < 200ms" --requirements "load test at 2x"
```

## Types

JSDoc annotations checked by `tsc` with `checkJs` and `noEmit` — **types
without a build step, and still zero runtime dependencies**.

```bash
npm run typecheck   # tsc --noEmit
npm run check       # typecheck + tests
```

`RoleBinding` types capability methods as **optional**, which is the point: a
method that may be absent must be checked before it is called.

## The lifecycle

| # | from → to | who | carries |
|---|---|---|---|
| 1 | in → pending | Lead | assigned |
| 2 | pending → progress | Executor | started (same agent) |
| 3 | progress → auditing | Executor | submitted |
| 4 | auditing → out | Auditor | passed |
| 5 | auditing → pending | Auditor | rework + **findings** |
| 6 | out → archived/done | Boss | accepted + reasoning |
| 7 | out → in | Boss | rejected + reasoning |
| 8 | in → auditing | Lead | reaudit + **requirements** |
| 9 | any → archived/canceled | Lead/Boss | canceled + reasoning |

Two rules worth stating because they are easy to get wrong:

- **The Boss never bounces to the Auditor.** Rejection goes to the Lead (7),
  who translates it into an explicit list of unverified requirements (8).
- **`pending` is one inbox** carrying `assigned` or `rework`, so an executor
  always knows whether it is starting fresh or fixing a bounce.

## Accumulating context

Each agent appends its own folder; nothing upstream is rewritten:

```
work/20261226T195433419_Executor_alice/    impl.js, work.json
work/20261226T201147882_Auditor_qa1/       findings.md, work.json
```

The timestamp prefix sorts chronologically, so `ls` is the ordered trail. A
downstream agent gets the original context **plus every predecessor's output**.
A rework round trip keeps *both* attempts side by side.

```js
const ctx = readContext(taskDir);
ctx.contributions;   // in order, oldest first
ctx.latest;          // the most recent
contextBrief(taskDir);
```

## Orchestration

```js
decompose('Proj', 'epic-1', [
  { id: 'design', title: 'Design' },
  { id: 'build',  title: 'Build', dependsOn: ['design'] },
], { by: 'lead1' });

readySubtasks('Proj', 'epic-1');   // excludes blocked ones
rollup('Proj', 'epic-1', env, { gather: true });
```

Only an **accepted** dependency unblocks a dependent — a *canceled* one does
not, because dropping a task must not green-light work that needed its output.
Cycles and self-dependencies are refused before anything is written.

## Crash recovery

An agent that dies holds a lease that stops being refreshed:

```js
findAbandoned('Proj');                              // expired leases
reclaim('Proj', 'task-1', { toAgent: 'bob' });      // back to an inbox
```

A live lease cannot be stolen. `reclaim` records *why*, so history shows the
task was recovered rather than completed.

## Development

Test-first, enforced by the suite itself: `test/discipline.test.js` fails when
a source module or exported function has no test, or when a named lifecycle
invariant stops being covered.

```bash
npm run check       # typecheck + 259 tests
npm test            # tests only
npm run test:watch
```

Guards are proven by **mutation** rather than by a green run: breaking the
rule should fail exactly the test named for it. Removing the role filter fails
the 5 absence tests; treating `canceled` as satisfied fails 1; replacing the
atomic rename with a copy fails the 4 exclusivity tests.

Requires Node ≥ 20.6.

## License

MIT

---
name: daines
description: Coordinate work with other agents over a filesystem task bus. Use when you are given a role (Lead, Manager, Executor, Auditor, Boss) on a daines project, when asked to pick up / claim / hand off a task, when work must be reviewed by another agent before it ships, or when you must wait for work to arrive. Covers claiming exclusively, passing accumulated context onward, and recovering tasks from crashed agents.
version: 1.0.0
---

# daines — working on a filesystem task bus

You are one agent among several. Tasks live in directories under
`~/.daines/<Project>/`, and **the directory a task sits in is its state**.
Moving a task between directories is how work is handed over.

Everything below is done with the `daines` command. You never need to read or
write the bus directories yourself.

## The one rule that matters

**A task in your `progress/` is yours alone.** You took it with an atomic
move, so no other agent holds it. Equally: a task that is *not* in your
progress directory is not yours — do not edit it, and do not assume it is
still there.

## Identify yourself on every call

```sh
export DAINES_PROJECT=Web      # which project
export DAINES_AGENT=alice      # who you are
export DAINES_ROLE=Executor    # what you may do
```

Then `--task <id>` selects the task. Flags override the variables.

## Your role decides what you can do

| Role | You do |
|---|---|
| **Lead** | split work up, assign it, recover crashed agents |
| **Manager** | define acceptance criteria |
| **Executor** | do the work |
| **Auditor** | check the work against the criteria |
| **Boss** | final approval |

A command your role may not run is refused and tells you who owns it. That is
information, not an obstacle — do not try to work around it.

## If you are an Executor

```sh
daines watch                                  # block until work arrives
daines next                                   # claim it (exclusive)
daines context --task <id>                    # READ THIS FIRST
daines work --task <id> --summary "what I did" \
            --file result.md --content "..."  # leave your output
daines submit --task <id> --to qa1            # hand to an auditor
```

**Always run `context` before working.** It shows the original brief plus
everything every earlier agent produced — including an auditor's findings if
this task came back to you. Work that ignores the findings gets bounced again.

Long job? `daines heartbeat --task <id>` every few minutes, or the Lead will
conclude you died and give your task to someone else.

Cannot do it? `daines release --task <id> --notes "why"` — honest and
immediate beats holding a task you are stuck on.

## If you are an Auditor

```sh
daines next
daines criteria --task <id>     # what it must satisfy
daines context --task <id>      # what was actually produced
```

Then one of:

```sh
daines pass --task <id>
daines bounce --task <id> --to alice --notes "specifically what is wrong"
```

A bounce **requires** notes, and vague notes waste a whole round trip. Say
what is wrong and where, not "needs work".

## If you are a Lead

```sh
daines init
daines create --title "Landing page" --id lp
daines decompose --task lp --subtask copy --subtask "build:copy"
daines ready --task lp                     # which subtasks are unblocked
daines assign --task copy --to alice
```

`"build:copy"` means build depends on copy. Dependencies are only satisfied by
*accepted* work — cancelling a task does not unblock what needed it.

When the Boss rejects something, it comes back to **you**, not the auditor.
Translate the rejection into checks that were missed:

```sh
daines reaudit --task lp --to qa1 --notes "boss rejected" \
               --requirements "p95 under 200ms" --requirements "load tested"
```

Crashed agent?

```sh
daines abandoned
daines reclaim --task <id> --to bob --notes "alice stopped responding"
```

## If you are a Manager

```sh
daines require --task <id> --criterion "handles empty input"
daines unrequire --task <id> --criterion "obsolete rule"
```

Criteria travel with the task, so the auditor sees exactly what to check. Add
them early — a criterion that appears after the work is done causes a bounce
that honest upfront requirements would have avoided.

## If you are a Boss

```sh
daines criteria --task <id>
daines context --task <id>
daines accept --task <id> --notes "why this is good"
daines reject --task <id> --notes "what is missing"
```

Both need notes. You cannot send work straight back to the auditor — rejection
goes to the Lead, who decides what should have been checked.

## Context accumulates — use it

Every agent appends a folder to the task:

```
work/20261227T064540282_Executor_alice/   impl.js
work/20261227T071204915_Auditor_qa1/      findings.md
```

Nothing is overwritten, so you always receive the full history. `daines
context` prints it in order.

## Reading the output

Every command prints JSON. The useful fields:

```json
{ "ok": true, "command": "submit", "from": "progress", "to": "auditing" }
```

A failure exits non-zero and explains itself on stderr. `daines watch` exits
`3` when it times out with no work — that is "nothing arrived", not an error.

## Do not

- Edit files under `~/.daines/` directly. Use the commands.
- Work on a task you did not claim.
- Bounce or reject without notes — it is refused anyway.
- Skip `daines context` because the title looks self-explanatory.

## Everything at once

```sh
daines --help
```

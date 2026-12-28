#!/bin/sh
# End-to-end: the SHIPPED command, driven exactly as an agent drives it.
#
# The unit tests exercise the modules; this drives bin/daines.js as separate
# OS processes over real files. That difference matters — argv parsing, exit
# codes, env fallbacks and multi-process contention only exist out here.
#
#   sh tests-e2e/e2e.sh              against the working tree
#   DAINES_E2E_PKG=1 sh tests-e2e/e2e.sh   against the published npm package
#
# Exits non-zero if any check fails, so CI can gate on it.
set -e

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
WORK="/tmp/daines-e2e-$$"

if [ "${DAINES_E2E_PKG:-0}" = "1" ]; then
  # Install once into a scratch dir and call the binary by ABSOLUTE path.
  # `npx pkg` resolves relative to the current directory, and this script
  # changes directory during the skill checks, which made npx report
  # "daines: not found" midway through an otherwise healthy run.
  VERSION="${DAINES_E2E_VERSION:-latest}"
  # Unique per run: rm -rf cannot fully remove a node_modules tree under
  # PRoot, so a reused path would leave a non-empty dir and break npm install.
  PKGDIR="/tmp/daines-e2e-pkg-$$-$(date +%s)"
  mkdir -p "$PKGDIR"
  # Keep npm's own error: a freshly published version is briefly unfetchable
  # (ENOTARGET) while the registry stages the tarball, and that is a WAIT, not
  # a failure. Swallowing the output made the two cases indistinguishable.
  if ! ( cd "$PKGDIR" && npm init -y >/dev/null 2>&1 && npm install "daines@$VERSION" --no-audit --no-fund > "$PKGDIR/install.log" 2>&1 ); then
    echo "could not install daines@$VERSION into $PKGDIR" >&2
    sed -n '1,10p' "$PKGDIR/install.log" >&2
    echo "  (a just-published version can take ~1 min to become fetchable)" >&2
    exit 1
  fi
  RUN="node $PKGDIR/node_modules/daines/bin/daines.js"
  WHAT="published package ($VERSION)"
else
  RUN="node $ROOT/bin/daines.js"
  WHAT="working tree"
fi

DAINES_HOME="$WORK/bus"
export DAINES_HOME
# Deliberately unset: a leaked DAINES_* from the caller's shell has silently
# corrupted runs before, so the suite must not inherit any identity.
unset DAINES_PROJECT DAINES_AGENT DAINES_ROLE DAINES_TASK

PASS=0
FAIL=0
ok()   { PASS=$((PASS + 1)); printf '\033[32m  OK  \033[0m%s\n' "$*"; }
bad()  { FAIL=$((FAIL + 1)); printf '\033[31m  FAIL\033[0m %s\n' "$*"; }
step() { printf '\n\033[1m%s\033[0m\n' "$*"; }

cleanup() { rm -rf "$WORK" "${PKGDIR:-/nonexistent}"; }
trap cleanup EXIT INT TERM
mkdir -p "$WORK"

# Assert helpers. `want` greps stdout; `code` checks the exit status.
want() { # want <description> <pattern> <output>
  if printf '%s' "$3" | grep -q "$2"; then ok "$1"; else
    bad "$1"
    printf '      expected to match: %s\n' "$2"
    printf '      got: %s\n' "$(printf '%s' "$3" | head -3 | tr '\n' ' ')"
  fi
}
missing() { # missing <description> <pattern> <output>
  if printf '%s' "$3" | grep -q "$2"; then
    bad "$1"
    printf '      should NOT have matched: %s\n' "$2"
  else ok "$1"; fi
}
code() { # code <description> <expected> <actual>
  if [ "$2" = "$3" ]; then ok "$1"; else bad "$1 (expected exit $2, got $3)"; fi
}

printf '\033[1mdaines e2e — %s\033[0m\n' "$WHAT"
printf 'bus: %s\n' "$DAINES_HOME"

# ---------------------------------------------------------------- setup
step '1. the command runs at all'
OUT=$($RUN --help 2>&1) || true
want 'help names the bus' 'filesystem bus' "$OUT"
want 'help lists commands' 'assign' "$OUT"

step '2. project and task creation'
OUT=$($RUN --project Web --agent lead1 --role Lead init 2>&1)
want 'init reports the project' '"project": "Web"' "$OUT"
[ -d "$DAINES_HOME/Web/in" ] && ok 'in/ exists on disk' || bad 'in/ missing'
[ -d "$DAINES_HOME/Web/archived/done" ] && ok 'archived/done exists' || bad 'archived/done missing'

OUT=$($RUN --project Web --agent lead1 --role Lead create --title 'Landing page' --id lp 2>&1)
want 'create returns the id' '"taskId": "lp"' "$OUT"

# ------------------------------------------------------------ constraints
step '3. roles are enforced across process boundaries'
set +e
OUT=$($RUN --project Web --agent alice --role Executor --task lp assign --to bob 2>&1); RC=$?
set -e
code 'an Executor cannot assign' 1 "$RC"
want 'and is told who can' 'belongs to Lead' "$OUT"

set +e
OUT=$($RUN --project Web --agent qa1 --role Auditor --task lp pass --to boss 2>&1); RC=$?
set -e
code 'a flag outside the command is refused' 1 "$RC"
want 'naming the allowed flags' 'not allowed for "pass"' "$OUT"

set +e
OUT=$($RUN --project Web --agent lead1 --role Lead --task lp assign 2>&1); RC=$?
set -e
code 'a missing required flag is refused' 1 "$RC"
want 'with usage' 'missing required flag: --to' "$OUT"

# ------------------------------------------------------------- manager
step '4. the Manager owns acceptance criteria'
OUT=$($RUN --project Web --agent pm1 --role Manager --task lp require --criterion 'mobile first' 2>&1)
want 'a criterion is added' 'mobile first' "$OUT"

set +e
OUT=$($RUN --project Web --agent alice --role Executor --task lp require --criterion sneaky 2>&1); RC=$?
set -e
code 'a non-Manager cannot set requirements' 1 "$RC"

OUT=$($RUN --project Web --agent lead1 --role Lead --task lp criteria 2>&1)
want 'criteria are readable' 'mobile first' "$OUT"

# --------------------------------------------------------- orchestration
step '5. decomposition and dependencies'
OUT=$($RUN --project Web --agent lead1 --role Lead --task lp decompose --subtask copy --subtask 'build:copy' 2>&1)
want 'two subtasks created' 'copy' "$OUT"

OUT=$($RUN --project Web --agent lead1 --role Lead --task lp ready 2>&1)
want 'copy is ready' '"taskId": "copy"' "$OUT"
missing 'build is blocked by its dependency' '"taskId": "build"' "$OUT"

# ------------------------------------------------------- exclusive claim
step '6. exclusive claim under real contention'
$RUN --project Web --agent lead1 --role Lead --task copy assign --to queue > /dev/null 2>&1

# Five processes race for ONE task. Exactly one may win.
WINNERS="$WORK/winners"
: > "$WINNERS"
for a in w1 w2 w3 w4 w5; do
  ( $RUN --project Web --agent "$a" --role Executor next --from queue 2>/dev/null \
      | grep -q '"taskId"' && echo "$a" >> "$WINNERS" ) &
done
wait
COUNT=$(wc -l < "$WINNERS" | tr -d ' ')
if [ "$COUNT" = "1" ]; then ok "exactly one of five agents claimed it (winner: $(cat "$WINNERS"))"
else bad "expected 1 winner, got $COUNT: $(tr '\n' ' ' < "$WINNERS")"; fi

HOLDER=$(cat "$WINNERS")
OUT=$($RUN --project Web --agent lead1 --role Lead list --stage progress 2>&1)
want 'the task sits in the winner progress dir' "\"agent\": \"$HOLDER\"" "$OUT"

set +e
OUT=$($RUN --project Web --agent intruder --role Executor --task copy heartbeat 2>&1); RC=$?
set -e
code 'a bystander cannot touch a held task' 1 "$RC"

# ------------------------------------------------- work, audit, rejection
step '7. work accumulates and travels'
$RUN --project Web --agent "$HOLDER" --role Executor --task copy work \
     --summary 'first draft' --file copy.md --content '# Buy things' > /dev/null 2>&1
OUT=$($RUN --project Web --agent lead1 --role Lead --task copy context 2>&1)
want 'the contribution is visible' 'copy.md' "$OUT"
want 'attributed to its author' "$HOLDER" "$OUT"

$RUN --project Web --agent "$HOLDER" --role Executor --task copy submit --to qa1 > /dev/null 2>&1
OUT=$($RUN --project Web --agent qa1 --role Auditor --task copy bounce --to "$HOLDER" --notes 'headline too vague' 2>&1)
want 'the auditor can bounce with findings' '"to": "pending"' "$OUT"

OUT=$($RUN --project Web --agent lead1 --role Lead --task copy inspect 2>&1)
want 'the bounce reason is recorded' '"reason": "rework"' "$OUT"
want 'and the findings travel with it' 'headline too vague' "$OUT"

step '8. second pass through to the Boss'
$RUN --project Web --agent "$HOLDER" --role Executor --task copy start > /dev/null 2>&1
$RUN --project Web --agent "$HOLDER" --role Executor --task copy work \
     --summary 'second draft' --file copy.md --content '# Ship in 5 minutes' > /dev/null 2>&1
$RUN --project Web --agent "$HOLDER" --role Executor --task copy submit --to qa1 > /dev/null 2>&1
$RUN --project Web --agent qa1 --role Auditor --task copy pass > /dev/null 2>&1

OUT=$($RUN --project Web --agent lead1 --role Lead --task copy context 2>&1)
want 'both drafts are kept, not overwritten' 'first draft' "$OUT"
want 'including the later one' 'second draft' "$OUT"

# `reject --to qa1` would be caught by FLAG validation before the transition
# table is reached, so it proves nothing about routing. Assert the rule where
# it actually lives: rejection must land in in/, never in auditing/.
OUT=$($RUN --project Web --agent boss1 --role Boss --task copy reject --notes 'brand voice unchecked' 2>&1)
want 'rejection returns to the Lead' '"to": "in"' "$OUT"
missing 'and never straight to the auditor' '"to": "auditing"' "$OUT"

set +e
OUT=$($RUN --project Web --agent lead1 --role Lead --task copy reaudit --to qa1 --notes redo 2>&1); RC=$?
set -e
code 'reaudit without requirements is refused' 1 "$RC"

$RUN --project Web --agent lead1 --role Lead --task copy reaudit --to qa1 \
     --notes 'boss rejected' --requirements 'brand voice checked' > /dev/null 2>&1
$RUN --project Web --agent qa1 --role Auditor --task copy pass > /dev/null 2>&1
OUT=$($RUN --project Web --agent boss1 --role Boss --task copy accept --notes approved 2>&1)
want 'accepted into archived/done' '"to": "archived"' "$OUT"

OUT=$($RUN --project Web --agent lead1 --role Lead --task build ready 2>&1 || true)
OUT=$($RUN --project Web --agent lead1 --role Lead --task lp ready 2>&1)
want 'the dependent subtask is now unblocked' '"taskId": "build"' "$OUT"

# ------------------------------------------------------ crash recovery
step '9. a crashed agent does not hold a task forever'
$RUN --project Web --agent lead1 --role Lead create --title Orphan --id orph > /dev/null 2>&1
$RUN --project Web --agent lead1 --role Lead --task orph assign --to ghost > /dev/null 2>&1
$RUN --project Web --agent ghost --role Executor --task orph start > /dev/null 2>&1

OUT=$($RUN --project Web --agent lead1 --role Lead abandoned 2>&1)
missing 'a live lease is not abandoned' '"taskId": "orph"' "$OUT"

OUT=$($RUN --project Web --agent lead1 --role Lead abandoned --since 600000 2>&1)
want 'a lapsed lease is detected' '"taskId": "orph"' "$OUT"

set +e
OUT=$($RUN --project Web --agent lead1 --role Lead --task orph reclaim --to rescuer --notes 'too soon' 2>&1); RC=$?
set -e
code 'a live lease cannot be stolen' 1 "$RC"

OUT=$($RUN --project Web --agent lead1 --role Lead --task orph reclaim --to rescuer --notes 'ghost died' --since 600000 2>&1)
want 'and the task is handed to someone else' '"newAgent": "rescuer"' "$OUT"

# ------------------------------------------------------------- waiting
step '10. an agent can wait for work'
set +e
OUT=$($RUN --project Web --agent idle --role Executor watch --timeout 600 2>&1); RC=$?
set -e
code 'watch times out cleanly with no work' 3 "$RC"

$RUN --project Web --agent lead1 --role Lead create --title Later --id later > /dev/null 2>&1
( sleep 1; $RUN --project Web --agent lead1 --role Lead --task later assign --to waiter > /dev/null 2>&1 ) &
OUT=$($RUN --project Web --agent waiter --role Executor watch --timeout 15000 2>&1)
wait
want 'watch wakes when a task arrives' '"taskId": "later"' "$OUT"

# --------------------------------------------------------------- skill
step '11. the skill installs for both agents'
SKILLHOME="$WORK/agenthome"
mkdir -p "$SKILLHOME" "$WORK/codexproj"
printf '# House rules\n\nRun the linter.\n' > "$WORK/codexproj/AGENTS.md"

OUT=$(HOME="$SKILLHOME" $RUN skill claude 2>&1)
[ -f "$SKILLHOME/.claude/skills/daines/SKILL.md" ] \
  && ok 'installed for Claude Code' || bad "not installed for Claude: $OUT"

OUT=$(cd "$WORK/codexproj" && $RUN skill codex . 2>&1)
want 'installed for Codex' 'AGENTS.md' "$OUT"
grep -q 'House rules' "$WORK/codexproj/AGENTS.md" \
  && ok 'a hand-written AGENTS.md survives' || bad 'existing AGENTS.md was destroyed'

(cd "$WORK/codexproj" && $RUN skill codex . > /dev/null 2>&1)
BLOCKS=$(grep -c 'daines:start' "$WORK/codexproj/AGENTS.md")
[ "$BLOCKS" = "1" ] && ok 're-installing replaces rather than duplicates' \
                    || bad "expected 1 skill block, found $BLOCKS"

# -------------------------------------------------------------- journal
step '12. the journal survived the whole story'
ARCHIVE="$DAINES_HOME/Web/archived/done/copy/events"
if [ -d "$ARCHIVE" ]; then
  COUNT=$(ls "$ARCHIVE" | wc -l | tr -d ' ')
  [ "$COUNT" -ge 10 ] && ok "the archived task kept $COUNT events" \
                      || bad "expected >= 10 events, found $COUNT"
  CHAIN=$(cat "$ARCHIVE"/*.json | grep -o '"type": "[a-z-]*"' | sed 's/.*: "//;s/"//' | tr '\n' ' ')
  printf '      %s\n' "$CHAIN"
  for e in created assigned started submitted rework passed rejected reaudit accepted; do
    printf '%s' "$CHAIN" | grep -q "$e" || bad "journal missing: $e"
  done
  ok 'every stage of the story is in the journal'
else
  bad "archived task not found at $ARCHIVE"
fi

# --------------------------------------------------------------- result
printf '\n\033[1m%s passed, %s failed\033[0m\n' "$PASS" "$FAIL"
[ "$FAIL" -eq 0 ] || exit 1

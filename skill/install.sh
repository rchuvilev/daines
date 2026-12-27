#!/bin/sh
# Install the daines skill for Claude Code and/or Codex.
#
# The SKILL.md body is identical for both; only the placement differs:
#   Claude Code  ~/.claude/skills/daines/SKILL.md   (auto-discovered)
#   Codex        <repo>/AGENTS.md                   (read at repo root)
#
# Usage:
#   ./install.sh                 install for every agent detected
#   ./install.sh claude          Claude Code only
#   ./install.sh codex [dir]     Codex only, into dir (default: cwd)
#   ./install.sh --uninstall     remove what this script installed

set -e
HERE=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
SKILL="$HERE/SKILL.md"
CLAUDE_DIR="${CLAUDE_SKILLS_DIR:-$HOME/.claude/skills}/daines"
MARK_START="<!-- daines:start -->"
MARK_END="<!-- daines:end -->"

[ -f "$SKILL" ] || { echo "SKILL.md not found at $SKILL" >&2; exit 1; }

install_claude() {
  mkdir -p "$CLAUDE_DIR"
  cp "$SKILL" "$CLAUDE_DIR/SKILL.md"
  echo "claude: $CLAUDE_DIR/SKILL.md"
}

install_codex() {
  target="${1:-$PWD}/AGENTS.md"
  # Replace only our own block so a hand-written AGENTS.md survives.
  if [ -f "$target" ] && grep -q "$MARK_START" "$target" 2>/dev/null; then
    tmp="$target.daines.tmp"
    awk -v s="$MARK_START" -v e="$MARK_END" '
      $0 ~ s {skip=1} !skip {print} $0 ~ e {skip=0}
    ' "$target" > "$tmp"
    mv "$tmp" "$target"
  fi
  {
    [ -f "$target" ] && [ -s "$target" ] && echo ""
    echo "$MARK_START"
    cat "$SKILL"
    echo "$MARK_END"
  } >> "$target"
  echo "codex:  $target"
}

uninstall() {
  rm -rf "$CLAUDE_DIR" && echo "removed $CLAUDE_DIR" || true
  target="$PWD/AGENTS.md"
  if [ -f "$target" ] && grep -q "$MARK_START" "$target"; then
    tmp="$target.daines.tmp"
    awk -v s="$MARK_START" -v e="$MARK_END" '
      $0 ~ s {skip=1} !skip {print} $0 ~ e {skip=0}
    ' "$target" > "$tmp"
    mv "$tmp" "$target"
    echo "removed the daines block from $target"
  fi
}

case "${1:-auto}" in
  claude)      install_claude ;;
  codex)       install_codex "$2" ;;
  --uninstall) uninstall ;;
  auto)
    installed=0
    if [ -d "$HOME/.claude" ]; then install_claude; installed=1; fi
    if [ -f "$PWD/AGENTS.md" ] || command -v codex >/dev/null 2>&1; then
      install_codex "$PWD"; installed=1
    fi
    if [ "$installed" -eq 0 ]; then
      echo "no agent detected; pick one explicitly:" >&2
      echo "  $0 claude" >&2
      echo "  $0 codex [dir]" >&2
      exit 1
    fi
    ;;
  *) echo "usage: $0 [claude|codex [dir]|--uninstall]" >&2; exit 2 ;;
esac

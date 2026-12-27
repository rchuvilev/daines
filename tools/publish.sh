#!/bin/sh
# Publish daines to npm using NPM_TOKEN.
#
# The token is written to a TEMPORARY .npmrc that is removed on exit, so it
# never lands in the repository or in a shell history. `npm publish` is run
# with --access public because a fresh unscoped package defaults to private
# on paid accounts and fails late otherwise.
#
# Usage:
#   . ./.env && sh tools/publish.sh          publish
#   . ./.env && sh tools/publish.sh --dry    build and validate, publish nothing

set -e
HERE=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
cd "$HERE"

DRY=0
[ "$1" = "--dry" ] && DRY=1

NAME=$(node -p "require('./package.json').name")
VERSION=$(node -p "require('./package.json').version")

if [ -z "$NPM_TOKEN" ] && [ "$DRY" -eq 0 ]; then
  echo "NPM_TOKEN is not set." >&2
  echo "  cp .sample.env .env   # then fill it in" >&2
  echo "  . ./.env && sh tools/publish.sh" >&2
  exit 2
fi

# Refuse to republish a version that already exists: npm rejects it anyway,
# but failing here says WHY and names the next step.
PUBLISHED=$(npm view "$NAME" version 2>/dev/null || echo "")
if [ -n "$PUBLISHED" ] && [ "$PUBLISHED" = "$VERSION" ]; then
  echo "$NAME@$VERSION is already published." >&2
  echo "  npm version patch --no-git-tag-version   # then publish again" >&2
  exit 2
fi

echo "publishing $NAME@$VERSION (registry has: ${PUBLISHED:-nothing})"

if [ "$DRY" -eq 1 ]; then
  npm publish --dry-run --access public
  echo "dry run only; nothing was published"
  exit 0
fi

NPMRC="$HERE/.npmrc.publish.$$"
cleanup() { rm -f "$NPMRC"; }
trap cleanup EXIT INT TERM

printf '//registry.npmjs.org/:_authToken=%s\n' "$NPM_TOKEN" > "$NPMRC"
chmod 600 "$NPMRC"

npm publish --access public --userconfig "$NPMRC"

echo "published $NAME@$VERSION"
echo "verify by INSTALLING it, not by reading registry metadata:"
echo "  npx -y $NAME@$VERSION --help"

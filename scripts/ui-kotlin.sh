#!/bin/bash
# Usage: scripts/ui-kotlin.sh <worktree> <name> <portbase> <groups...>
# Runs Playwright groups on the worktree's committed HEAD, in a fresh copy, against the Kotlin
# server. Every port moves off its default, so runs side by side don't collide:
#   3001 -> portbase, 3002 -> +1, 3003 -> +2, 4174 -> +3, 4175 -> +4, 4176 -> +5.
# Prints one <group>=<exit code> line per group and its summary; logs go to $TMPDIR/ui-kotlin-<name>/.
# The worktree's node_modules is only read: the copy gets a directory of per-package links.
set -u
if [ $# -lt 4 ]; then
  echo "Usage: $0 <worktree> <name> <portbase> <groups...>" >&2
  exit 2
fi
WT=$(cd "$1" && pwd) || exit 2
NAME=$2
BASE=$3
shift 3
OUT=${TMPDIR:-/tmp}/ui-kotlin-$NAME
COPY=$OUT/copy
if [ -z "${JAVA_HOME:-}" ] && command -v mise > /dev/null; then
  JAVA_HOME=$(mise where java@temurin-25.0.5+8.0.LTS)
fi
export JAVA_HOME
export PATH="$JAVA_HOME/bin:$PATH"

rm -rf "$OUT"
mkdir -p "$COPY"
git -C "$WT" archive HEAD | tar -x -C "$COPY"
SHARED=$(readlink -f "$WT/node_modules")
mkdir "$COPY/node_modules"
for entry in "$SHARED"/* "$SHARED"/.bin; do
  [ -e "$entry" ] && ln -s "$entry" "$COPY/node_modules/$(basename "$entry")"
done
cd "$COPY" || exit 1

PORTS="3001 3002 3003 4174 4175 4176"
# Only text files that name one of the ports; binary files, such as the snapshots, are left alone.
FILES=$(grep -rlIwE "${PORTS// /|}" playwright.config.ts vite.config.ts vite.sandbox.config.ts package.json ui-tests src backend/src/testServer backend/bin 2>/dev/null)
offset=0
for port in $PORTS; do
  # shellcheck disable=SC2086
  sed -i -E "s/\b$port\b/@PORT$offset@/g" $FILES
  offset=$((offset + 1))
done
for offset in 0 1 2 3 4 5; do
  # shellcheck disable=SC2086
  sed -i "s/@PORT$offset@/$((BASE + offset))/g" $FILES
done

"$JAVA_HOME/bin/java" -version > /dev/null 2>&1 || { echo "java=missing"; exit 1; }
backend/gradlew -p backend --no-daemon bootJar installDist installTestServer > "$OUT/gradle.log" 2>&1
echo "gradle=$?"

# Vite's proxy sends Host 127.0.0.1:<port>, which the Kotlin server's Host check needs to allow.
export HOST=127.0.0.1 ALLOWED_HOSTS=127.0.0.1 TSX_DISABLE_CACHE=1 PLAYWRIGHT_TRANSFORM_CACHE_DIR="$COPY/.playwright-cache"
for group in "$@"; do
  CI=1 UI_GROUP=$group npx playwright test > "$OUT/$group.log" 2>&1
  echo "$group=$?"
  grep -E "^\s+[0-9]+ (passed|failed|flaky|skipped|did not run)" "$OUT/$group.log"
done
cd / && [ -z "${KEEP:-}" ] && rm -rf "$COPY"
exit 0

#!/bin/bash
# Usage: scripts/verify-kotlin.sh <worktree> <name> <pgport>
# Checks the worktree's committed HEAD in a fresh copy: the Kotlin backend's build and tests
# against a throwaway Postgres on 127.0.0.1:<pgport>, then the SPA's typecheck, lint, build and
# unit tests. Prints one <step>=<exit code> line per step; logs go to $TMPDIR/verify-kotlin-<name>/.
# The worktree's node_modules (often a link to a shared tree) is only read: the copy gets a
# directory of per-package links, so caches land in the copy.
set -u
if [ $# -ne 3 ]; then
  echo "Usage: $0 <worktree> <name> <pgport>" >&2
  exit 2
fi
WT=$(cd "$1" && pwd) || exit 2
NAME=$2
PGPORT=$3
OUT=${TMPDIR:-/tmp}/verify-kotlin-$NAME
COPY=$OUT/copy
CONTAINER=verify-kotlin-$NAME-pg
JAVA_RUN=${JAVA_RUN:-}
if [ -z "$JAVA_RUN" ] && command -v mise > /dev/null; then
  JAVA_RUN="mise exec java@temurin-25.0.5+8.0.LTS --"
fi

rm -rf "$OUT"
mkdir -p "$COPY"
git -C "$WT" archive HEAD | tar -x -C "$COPY"
SHARED=$(readlink -f "$WT/node_modules")
if [ -d "$SHARED" ]; then
  mkdir "$COPY/node_modules"
  for entry in "$SHARED"/* "$SHARED"/.bin; do
    [ -e "$entry" ] && ln -s "$entry" "$COPY/node_modules/$(basename "$entry")"
  done
fi

cleanup() {
  docker stop "$CONTAINER" > /dev/null 2>&1
}
trap cleanup EXIT

PASSWORD=$(openssl rand -hex 16)
docker run --rm -d --name "$CONTAINER" -e POSTGRES_PASSWORD="$PASSWORD" -p "127.0.0.1:$PGPORT:5432" postgres:17-alpine > /dev/null || exit 1
until docker exec "$CONTAINER" pg_isready -h 127.0.0.1 -U postgres -q; do sleep 1; done
export TEST_DATABASE_URL="postgres://postgres:$PASSWORD@127.0.0.1:$PGPORT/postgres"

cd "$COPY" || exit 1
# CI makes the database tests fail, not skip, when they can't reach Postgres.
CI=1 $JAVA_RUN backend/gradlew -p backend --no-daemon check installDist installTestServer bootJar > "$OUT/gradle.log" 2>&1
echo "gradle=$?"
grep -hoE 'tests="[0-9]+" skipped="[0-9]+" failures="[0-9]+" errors="[0-9]+"' backend/build/test-results/test/*.xml 2>/dev/null |
  awk -F'"' '{t+=$2; s+=$4; f+=$6; e+=$8} END {printf "kotlin tests=%d skipped=%d failures=%d errors=%d\n", t, s, f, e}'

export TSX_DISABLE_CACHE=1
npm run -s typecheck > "$OUT/typecheck.log" 2>&1
echo "typecheck=$?"
# Biome's binary needs glibc 2.29 or later, which some hosts lack, so it runs in a container, read-only and offline.
docker run --rm --network none -v "$COPY":/src:ro -v "$SHARED":"$SHARED":ro -w /src "${LINT_IMAGE:-debian:bookworm-slim}" \
  node_modules/@biomejs/cli-linux-x64/biome lint . > "$OUT/lint.log" 2>&1
echo "lint=$?"
npm run -s build > "$OUT/build.log" 2>&1
echo "build=$?"
GITHUB_ACTIONS=true npm test > "$OUT/test.log" 2>&1
echo "test=$?"
grep -E '^ℹ (tests|pass|fail|skipped)' "$OUT/test.log"

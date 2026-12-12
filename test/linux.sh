#!/bin/sh
# Runs the whole test suite in a Linux container (Node 24, git, Python 3.11).
# Usage: sh test/linux.sh [node --test arguments]   (default: every test/*.test.mjs)
# The tracked and new files go in as a tar on stdin; the container makes its own git repo on
# branch `work` (not `main`, as on a CI runner) and runs as the non-root user `node`, as CI does (as root, a test that makes
# a folder unwritable would pass).
set -eu
cd "$(dirname "$0")/.."
IMAGE=${LYNCEUS_LINUX_IMAGE:-node:24-bookworm}
[ $# -gt 0 ] || set -- test/*.test.mjs
export COPYFILE_DISABLE=1
git ls-files -co --exclude-standard | tar --no-xattrs -cf - -T - |
  docker run --rm -i --user node -e HOME=/tmp/home "$IMAGE" sh -c '
    set -eu
    mkdir -p /tmp/home /tmp/work && cd /tmp/work
    tar -xf -
    git init -q -b work .
    git add -A
    git -c user.name=t -c user.email=t@t.invalid commit -qm init
    node --test "$@"
  ' sh "$@"

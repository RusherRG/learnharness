#!/usr/bin/env bash
# Weekly: rebase the fork's patches and personal-plugins onto upstream/main.
#
# The check runs in a throwaway git worktree, so the live checkout (which
# supervisord serves from .next/standalone) is untouched until everything
# passes. Only then does main move (a local fast-forward to the checked
# commit). It never pushes and never restarts anything; it prints the two
# commands for that.
#
#   ops/rebase-upstream.sh            check, then move main if it passes
#   ops/rebase-upstream.sh --check    check only; main stays where it is
set -euo pipefail
cd "$(dirname "$0")/.."
REPO=$PWD
CHECK_ONLY=0; [ "${1:-}" = "--check" ] && CHECK_ONLY=1

[ -z "$(git status --porcelain --untracked-files=no)" ] || { echo "ABORT: tracked changes in $REPO; commit or stash first"; exit 10; }
[ "$(git branch --show-current)" = main ] || { echo "ABORT: $REPO is not on main"; exit 11; }

git fetch -q upstream
BASE=$(git rev-parse --short upstream/main)
if git merge-base --is-ancestor upstream/main main; then
  echo "OK: main already contains upstream/main ($BASE); nothing to do"
  exit 0
fi

WT=$(mktemp -d "${TMPDIR:-/tmp}/lh-rebase.XXXXXX")
cleanup() { git -C "$REPO" worktree remove --force "$WT" 2>/dev/null || rm -rf "$WT"; git -C "$REPO" branch -D rebase-check 2>/dev/null || true; }
trap cleanup EXIT

git worktree add -q -B rebase-check "$WT" main
cd "$WT"
git rebase -q upstream/main || { git rebase --abort; echo "CONFLICT: our commits don't apply on upstream $BASE; main untouched. Resolve by hand: git rebase upstream/main"; exit 1; }

export ELECTRON_SKIP_BINARY_DOWNLOAD=1
npm ci --no-audit --no-fund >/dev/null 2>&1      || { echo "FAIL: npm ci"; exit 2; }
npm run plugins:setup >/dev/null 2>&1            || { echo "FAIL: plugins:setup"; exit 2; }
npm test >/dev/null 2>&1                         || { echo "FAIL: npm test (rerun in a checkout to see which)"; exit 3; }
npm run typecheck >/dev/null 2>&1                || { echo "FAIL: typecheck"; exit 4; }
npm run build >/dev/null 2>&1                    || { echo "FAIL: build"; exit 5; }
if [ -x personal-plugins/install.sh ]; then
  ( cd personal-plugins && LH_DATA_DIR="$WT/.plugin-check" ./install.sh >/dev/null ) || { echo "FAIL: personal plugins"; exit 6; }
fi
CHECKED=$(git rev-parse HEAD)

if [ "$CHECK_ONLY" -eq 1 ]; then
  echo "OK (check only): our commits rebase cleanly onto upstream $BASE and pass test, typecheck and build"
  exit 0
fi

cd "$REPO"
git reset -q --hard "$CHECKED"   # main had no tracked changes (checked above); this only moves it
cat <<MSG
OK: main rebased onto upstream $BASE and passed test, typecheck and build.
Next, by hand:
  cd $REPO && npm ci && ops/serve.sh && sudo supervisorctl restart learnharness
  git push --force-with-lease origin main
MSG

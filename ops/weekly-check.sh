#!/usr/bin/env bash
# Weekly cron job: run the upstream rebase check (--check: nothing changes),
# log the result, and notify only when there is something to act on.
#   nothing new upstream  -> log only
#   clean rebase          -> info:    "ready to rebase" (run ops/rebase-upstream.sh by hand)
#   conflict / failure    -> failure: alert, with the failing step
# Notifies through app-notify (server-containers docs/notifications) when it
# is installed; without it, the log is the only output. Never fails the cron.
set -uo pipefail
cd "$(dirname "$0")/.."
LOG_DIR="$HOME/.local/state/learnharness"; mkdir -p "$LOG_DIR"
LOG="$LOG_DIR/rebase-check.log"

out=$(ops/rebase-upstream.sh --check 2>&1); rc=$?
last=$(printf '%s\n' "$out" | grep -E '^(OK|CONFLICT|FAIL|ABORT)' | tail -1)
printf '%s rc=%s %s\n' "$(date -Iseconds)" "$rc" "${last:-no result line}" >> "$LOG"

notify() { command -v app-notify >/dev/null 2>&1 && app-notify "$@" || true; }
case "$rc:$last" in
  0:*"nothing to do"*) ;;
  0:*) notify --type info scripts "LearnHarness: upstream ready to rebase" \
         "$last. Run ~/Projects/learnharness/ops/rebase-upstream.sh, then serve.sh, restart and push." ;;
  *)   notify --type failure scripts "LearnHarness: weekly rebase check failed" \
         "$(printf "%s" "${last:-exit $rc}" | sed "s/\.$//"). Details: $LOG and a manual run of ops/rebase-upstream.sh --check." ;;
esac
exit 0

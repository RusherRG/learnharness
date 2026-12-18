#!/usr/bin/env bash
# Install (or refresh) this fork's crontab block for the current user.
# Idempotent: replaces everything between the markers. Run by hand, or by
# server-config's config/learnharness-cron.sh on container provision.
#   Mondays 06:00 local (the container's TZ): weekly upstream rebase check.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
BEGIN="# >>> LEARNHARNESS weekly-check >>>"
END="# <<< LEARNHARNESS weekly-check <<<"
LINE="0 6 * * 1 PATH=$HOME/.local/bin:/usr/local/bin:/usr/bin:/bin $HERE/weekly-check.sh >/dev/null 2>&1"
current=$(crontab -l 2>/dev/null || true)
stripped=$(printf '%s\n' "$current" | awk -v b="$BEGIN" -v e="$END" '$0==b{skip=1;next} $0==e{skip=0;next} !skip')
{ [ -n "$stripped" ] && printf '%s\n' "$stripped"; printf '%s\n%s\n%s\n' "$BEGIN" "$LINE" "$END"; } | crontab -
crontab -l | sed -n "\|$BEGIN|,\|$END|p"

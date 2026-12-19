#!/usr/bin/env bash
# Install each personal plugin as a Community plugin: <LH_DATA_DIR>/plugins/<id>/dist/.
# A plugin with a package.json is built into dist/; a plain-JS plugin keeps its runtime
# files in plugin/ (upstream's .gitignore ignores every dist/, so source can't live there).
# Only dist/ is replaced; the sibling data/ (plugin state) is kept. Each plugin's
# test/*.test.mjs runs first, and a failure stops before anything is copied.
# Afterwards: sudo supervisorctl restart learnharness, then enable the plugin in
# Settings -> Community plugins (first install only).
set -euo pipefail
cd "$(dirname "$0")"
: "${LH_DATA_DIR:=$HOME/.local/share/learnharness}"
for p in */; do
  p=${p%/}
  if [ -f "$p/package.json" ]; then ( cd "$p" && npm ci && npm run build ); src="$p/dist"
  elif [ -f "$p/plugin/manifest.json" ]; then src="$p/plugin"
  else continue; fi
  for t in "$p"/test/*.test.mjs; do   # a plugin's tests gate its install
    [ -f "$t" ] || continue
    # tsx (from the fork's own node_modules) lets the tests load the host's widget validators.
    tsx="$(cd .. && pwd)/node_modules/.bin/tsx"
    [ -x "$tsx" ] || { echo "tsx not found at $tsx; run npm ci in the fork first" >&2; exit 1; }
    "$tsx" "$t" "$src/main.js" >/dev/null 2>&1 || { echo "test failed: $t (not installed); rerun it with $tsx to see why" >&2; exit 1; }
  done
  id=$(node -p "require('./$src/manifest.json').id")
  [ "$id" = "$p" ] || { echo "manifest id '$id' must match folder '$p'" >&2; exit 1; }
  dest="$LH_DATA_DIR/plugins/$p"
  [ -L "$dest/dist" ] && { echo "refusing symlinked $dest/dist" >&2; exit 1; }
  mkdir -p "$dest"
  rsync -a --delete "$src/" "$dest/dist/"
  echo "installed $p -> $dest/dist"
done
echo "Restart: sudo supervisorctl restart learnharness; then enable new plugins in Settings -> Community plugins."

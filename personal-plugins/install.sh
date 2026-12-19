#!/usr/bin/env bash
# Install each personal plugin as a Community plugin: <LH_DATA_DIR>/plugins/<id>/dist/.
# A plugin with a package.json is built into dist/; a plain-JS plugin keeps its runtime
# files in plugin/ (upstream's .gitignore ignores every dist/, so source can't live there).
# Only dist/ is replaced; the sibling data/ (plugin state) is kept.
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
  id=$(node -p "require('./$src/manifest.json').id")
  [ "$id" = "$p" ] || { echo "manifest id '$id' must match folder '$p'" >&2; exit 1; }
  dest="$LH_DATA_DIR/plugins/$p"
  [ -L "$dest/dist" ] && { echo "refusing symlinked $dest/dist" >&2; exit 1; }
  mkdir -p "$dest"
  rsync -a --delete "$src/" "$dest/dist/"
  echo "installed $p -> $dest/dist"
done
echo "Restart: sudo supervisorctl restart learnharness; then enable new plugins in Settings -> Community plugins."

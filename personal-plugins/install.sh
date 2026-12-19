#!/usr/bin/env bash
# Install each personal plugin as a Community plugin: <LH_DATA_DIR>/plugins/<id>/dist/.
# A plugin with a package.json is built first; plain-JS plugins ship dist/ as is.
# Only dist/ is replaced; the sibling data/ (plugin state) is kept.
# Afterwards: sudo supervisorctl restart learnharness, then enable the plugin in
# Settings -> Community plugins (first install only).
set -euo pipefail
cd "$(dirname "$0")"
: "${LH_DATA_DIR:=$HOME/.local/share/learnharness}"
for p in */; do
  p=${p%/}
  [ -f "$p/dist/manifest.json" ] || [ -f "$p/package.json" ] || continue
  if [ -f "$p/package.json" ]; then ( cd "$p" && npm ci && npm run build ); fi
  id=$(node -p "require('./$p/dist/manifest.json').id")
  [ "$id" = "$p" ] || { echo "manifest id '$id' must match folder '$p'" >&2; exit 1; }
  dest="$LH_DATA_DIR/plugins/$p"
  [ -L "$dest/dist" ] && { echo "refusing symlinked $dest/dist" >&2; exit 1; }
  mkdir -p "$dest"
  rsync -a --delete "$p/dist/" "$dest/dist/"
  echo "installed $p -> $dest/dist"
done
echo "Restart: sudo supervisorctl restart learnharness; then enable new plugins in Settings -> Community plugins."

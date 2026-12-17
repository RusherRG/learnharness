#!/usr/bin/env bash
# Rebuild the standalone server after a pull or rebase. supervisord runs
# .next/standalone/server.js; restart it afterwards (as root in the container):
#   supervisorctl restart learnharness
set -euo pipefail
cd "$(dirname "$0")/.."
npm run build
node scripts/build-server.mjs
git checkout -q -- next-env.d.ts 2>/dev/null || true   # the build rewrites this generated file

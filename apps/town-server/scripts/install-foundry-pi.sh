#!/bin/bash
# Installs the foundry's coding agent (spec 7.2: @earendil-works/pi-coding-agent)
# into the zone runtime sandbox, where zone.foundry expects it:
#   $RUNTIME_ROOT/node_modules/@earendil-works/pi-coding-agent/dist/cli.js
# Idempotent: re-running upgrades in place.
set -eu
# Relative to the working directory, which is the repository root.
RUNTIME_ROOT="${1:-data/zones/zone.foundry/runtime}"
VERSION="${2:-${PI_CODING_AGENT_VERSION:-1.8.0}}"
REGISTRY="${PI_NPM_REGISTRY:-https://registry.npmmirror.com}"
if [ ! -d "$RUNTIME_ROOT" ]; then
  echo "runtime root does not exist: $RUNTIME_ROOT" >&2
  exit 1
fi
cd "$RUNTIME_ROOT"
if [ ! -f package.json ]; then
  printf '%s\n' '{"name":"zone-foundry-runtime","private":true,"dependencies":{}}' > package.json
fi
echo "installing @earendil-works/pi-coding-agent@${VERSION} from ${REGISTRY}"
npm install --prefix "$RUNTIME_ROOT" --registry "$REGISTRY" --no-audit --no-fund --omit=dev "@earendil-works/pi-coding-agent@${VERSION}"
CLI_JS="$RUNTIME_ROOT/node_modules/@earendil-works/pi-coding-agent/dist/cli.js"
if [ ! -f "$CLI_JS" ]; then
  echo "install finished but cli.js is missing: $CLI_JS" >&2
  exit 1
fi
echo "installed: $(node -e "console.log(require('$RUNTIME_ROOT/node_modules/@earendil-works/pi-coding-agent/package.json').version)")"
echo "cli: ${CLI_JS}"

set -e
cd "$(dirname "$0")"
command -v node >/dev/null || { echo "no node in WSL"; exit 0; }
node -v
mkdir -p /tmp/porf && cd /tmp/porf && [ -d node_modules/porffor ] || (npm_config_yes=true corepack pnpm@10 add porffor@0.0.0-alpha.23 >/dev/null 2>&1 || npm i porffor@0.0.0-alpha.23 >/dev/null 2>&1)
P=/tmp/porf/node_modules/.bin/porf
cd - >/dev/null
$P --version 2>&1 | head -2 || true
$P t.js 2>&1 | tail -2
timeout 120 $P wasm cell.js cell.porf.wasm 2>&1 | tail -3 || true
ls -la cell.porf.wasm 2>/dev/null || true

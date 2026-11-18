cd "$(dirname "$0")"
P=$(ls -d /tmp/porf/node_modules/.pnpm/porffor@0.0.0-alpha.23/node_modules/porffor/porf)
chmod +x $P
$P --help 2>&1 | head -30
echo "--- run t.js"; timeout 60 $P t.js 2>&1 | tail -3
echo "--- wasm"; timeout 120 $P wasm t.js t.wasm 2>&1 | tail -3; ls -la t.wasm 2>&1
echo "--- cell"; timeout 120 $P wasm cell.js cell.porf.wasm 2>&1 | tail -3; ls -la cell.porf.wasm 2>&1

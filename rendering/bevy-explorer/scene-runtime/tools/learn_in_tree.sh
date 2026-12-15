#!/usr/bin/env sh
# Copy the rewrite's tables to <out> with the codecs of the SDK in this repository learnt into
# them (`codecs/in-tree` and `in-tree.dev`), for the tables a client is given to be packed from:
# a scene built with the SDK of the client's own tree has its components written by the core
# in that SDK's shapes of them, though no table of that SDK is committed.
#
#   sh tools/learn_in_tree.sh <out>
#
# The SDK is the one in library/js-sdk-toolchain, installed and built (make install, make
# build: what the rewrite's library is built from too). It is bundled whole with its names kept
# (build_sdk_reference.js) as a scene whose node_modules are its packages, into
# built/rewrite/work/in-tree, and `scene_rewrite learn-codecs` reads its codecs out of that.
# Needs Node 24.
set -eu
[ $# -eq 1 ] && [ -n "$1" ] || { echo "usage: learn_in_tree.sh <out>" >&2; exit 1; }
# (where the caller is, before this goes anywhere else)
case $1 in
/*) out=$1 ;;
*) out=$(pwd)/$1 ;;
esac
cd "$(dirname "$0")/.."
guests=$(pwd)
toolchain=$(cd "$guests/../../../library/js-sdk-toolchain" && pwd)
work=$guests/built/rewrite/work/in-tree

fail() {
    echo "learn_in_tree: $*" >&2
    exit 1
}

command -v node >/dev/null || fail "node is not on the path"
for built in sdk-commands/dist/logic/bundle.js ecs/dist/components/generated; do
    [ -e "$toolchain/packages/@dcl/$built" ] ||
        fail "the SDK in library/js-sdk-toolchain is not built (make install, then make build)"
done

# a scene of the SDK's own packages: node_modules that are the packages themselves
rm -rf "$work"
mkdir -p "$work/scene/node_modules/@dcl"
cat >"$work/scene/scene.json" <<'JSON'
{ "ecs7": true, "runtimeVersion": "7", "main": "bin/index.js", "scene": { "parcels": ["0,0"], "base": "0,0" } }
JSON
cat >"$work/scene/package.json" <<'JSON'
{ "name": "in-tree-sdk", "version": "1.0.0" }
JSON
cat >"$work/scene/tsconfig.json" <<'JSON'
{
  "compilerOptions": { "jsx": "react", "allowJs": true, "strict": true, "baseUrl": "." },
  "include": ["src/**/*.ts", "src/**/*.tsx"],
  "extends": "@dcl/sdk/types/tsconfig.ecs7.json"
}
JSON
for package in sdk sdk-commands ecs react-ecs js-runtime; do
    ln -s "$toolchain/packages/@dcl/$package" "$work/scene/node_modules/@dcl/$package"
done
node "$guests/tools/build_sdk_reference.js" "$work/scene" "$work/reference" >"$work/build.log" 2>&1 ||
    fail "the reference was not built: $work/build.log"

rm -rf "$out"
mkdir -p "$out"
cp -R "$guests/scene_rewrite/tables/." "$out"
cd "$guests/scene_rewrite"
cargo run --release --locked --quiet -- learn-codecs "$work/reference/reference.twin.js" in-tree "$out"
cargo run --release --locked --quiet -- learn-codecs "$work/reference/reference.dev.js" in-tree.dev "$out"

#!/usr/bin/env bash
REPO="$(git -C "$(dirname "$0")" rev-parse --show-toplevel)"; LAB="$REPO/tooling/locomotion-lab"
# Serve the in-tree movement scene (rendering/bevy-explorer/source/movement-scene) as a local portable for the
# Bevy web client: http://localhost:8010, loaded with ?portables=http%3A%2F%2Flocalhost%3A8010 (replaces the
# default basiccontroller.dcl.eth).
#
#   bash bevy-drive/serve-local-scene.sh start    # sync a copy, build, serve on :8010 in the background, verify
#   bash bevy-drive/serve-local-scene.sh verify   # /about -> scenesUrn -> entity -> bin/game.js == the copy's, CORS
#   bash bevy-drive/serve-local-scene.sh status
#   SCENE_REV=219bc65f9 bash bevy-drive/serve-local-scene.sh start   # serve another commit's scene src
#   bash bevy-drive/serve-local-scene.sh stop     # tree kill (taskkill //T //F) of the server and anything on :8010
#   PORT=8011 SCENE_DIR=$LOCO/local-scene-a SCENE_REV=219bc65f9 bash bevy-drive/serve-local-scene.sh start   # a 2nd server
#   PORT=8012 SCENE_DIR=$LOCO/local-scene-c SCENE_SRC=$LOCO/stages/S5-cpu/empty-scene/src bash ... start  # any src dir
# SCENE_DIR keeps a second server's copy, build, log, pid and served.json apart from :8010's (default local-scene/).
#
# The tree is never built in place: it has no node_modules and `npm install` would rewrite its tracked
# package-lock.json. The copy lives in local-scene/movement-scene; its node_modules is a junction to
# harness/tuning/build-check/movement-scene/node_modules (same package.json / lock). Re-run `start` after editing
# the tree's scene (the copy does not follow the tree). The server is `sdk-commands start --no-browser --no-client`:
# it never opens a browser or launches an Explorer.
# Writes local-scene/served.json: commit, whether the tree's scene differs from HEAD, the urn, the game.js sha256.
set -euo pipefail
LOCO=$LAB
TREE=$REPO/rendering/bevy-explorer/source/movement-scene
DIR=${SCENE_DIR:-$LOCO/local-scene}
COPY=$DIR/movement-scene
NM_SRC=$LOCO/harness/tuning/build-check/movement-scene/node_modules
PORT=${PORT:-8010}
LOG=$DIR/server.log
PIDF=$DIR/server.pid
URL=http://localhost:$PORT

win_pids_on_port() {
  netstat -ano 2>/dev/null | tr -d '\r' | awk -v p=":$PORT" '$2 ~ p"$" && $4 == "LISTENING" {print $5}' | sort -u
}

stop() {
  local any=0
  if [ -f "$PIDF" ]; then
    local wp
    wp=$(cat "$PIDF")
    if taskkill //T //F //PID "$wp" >/dev/null 2>&1; then echo "killed tree of pid $wp"; any=1; fi
    rm -f "$PIDF"
  fi
  for wp in $(win_pids_on_port); do
    if taskkill //T //F //PID "$wp" >/dev/null 2>&1; then echo "killed pid $wp (listening on :$PORT)"; any=1; fi
  done
  sleep 1
  if [ -n "$(win_pids_on_port)" ]; then echo "STILL LISTENING on :$PORT: $(win_pids_on_port)"; exit 1; fi
  [ $any = 1 ] || echo "nothing was running on :$PORT"
  echo "stopped"
}

sync_copy() {
  mkdir -p "$COPY"
  # everything the scene build and preview read; not node_modules, bin, the blender tooling (source/)
  rm -rf "$COPY/src" "$COPY/assets" "$COPY/images"
  cp -r "$TREE/src" "$TREE/assets" "$TREE/images" "$COPY/"
  if [ -n "${SCENE_REV:-}" ]; then
    # serve the scene src of another commit (S5 before/after with one engine build), e.g. SCENE_REV=219bc65f9
    rm -rf "$COPY/src" "$DIR/rev-tmp" && mkdir -p "$DIR/rev-tmp"
    git -C $REPO archive "$SCENE_REV" rendering/bevy-explorer/source/movement-scene/src | tar -x -C "$DIR/rev-tmp"
    mv "$DIR/rev-tmp/rendering/bevy-explorer/source/movement-scene/src" "$COPY/src" && rm -rf "$DIR/rev-tmp"
    echo "== scene src from $SCENE_REV ($(git -C $REPO log -1 --format=%s "$SCENE_REV"))"
  elif [ -n "${SCENE_SRC:-}" ]; then
    rm -rf "$COPY/src" && cp -r "$SCENE_SRC" "$COPY/src"
    echo "== scene src from $SCENE_SRC"
  fi
  cp "$TREE/scene.json" "$TREE/package.json" "$TREE/package-lock.json" "$TREE/tsconfig.json" "$TREE/main.crdt" \
     "$TREE/.gitignore" "$COPY/"
  if [ ! -e "$COPY/node_modules" ]; then
    [ -d "$NM_SRC" ] || { echo "no $NM_SRC: run 'npm ci' (pnpm has no lock here) in a copy first"; exit 1; }
    powershell -NoProfile -Command "New-Item -ItemType Junction -Path '$(cygpath -w "$COPY/node_modules")' -Target '$(cygpath -w "$NM_SRC")' | Out-Null"
  fi
  cmp -s "$TREE/package.json" "$NM_SRC/../package.json" || { echo "package.json differs from build-check's: node_modules may not match"; exit 1; }
}

verify() {
  REPO="$REPO" node - "$URL" "$COPY" "$DIR/served.json" <<'EOF'
const [url, copy, out] = process.argv.slice(2)
const { createHash } = await import('node:crypto')
const { readFileSync, writeFileSync } = await import('node:fs')
const { execSync } = await import('node:child_process')
const fail = (m) => { console.log('VERIFY FAIL: ' + m); process.exit(1) }
const about = await fetch(`${url}/about`, { headers: { Origin: 'http://localhost:5173' } })
if (!about.ok) fail(`/about status ${about.status}`)
const cors = about.headers.get('access-control-allow-origin')
const a = await about.json()
// the engine's lookup_portable (restricted_actions): scenesUrn[0], else the active entity on pointer 0,0 of
// /about content.publicUrl (sdk-commands preview takes this path: its scenesUrn is empty), urn baseUrl <content>/contents/
let urn = a.configurations?.scenesUrn?.[0]
let via = 'scenesUrn'
if (!urn) {
  const content = a.content?.publicUrl ?? `${url}/content`
  const act = await fetch(`${content}/entities/active`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'http://localhost:5173' },
    body: JSON.stringify({ pointers: ['0,0'] }),
  })
  if (!act.ok) fail(`${content}/entities/active status ${act.status}`)
  const id = (await act.json())[0]?.id
  if (!id) fail('no active entity on pointer 0,0')
  urn = `urn:decentraland:entity:${id}?=&baseUrl=${content}/contents/`
  via = 'active entity 0,0 (engine logs "using active entity 0,0: <id>")'
}
const m = /^urn:decentraland:entity:([^?]+)\?(?:=&)?baseUrl=(.+)$/.exec(urn)
if (!m) fail(`unexpected urn ${urn}`)
const [, hash, baseUrl] = m
const ent = await (await fetch(`${baseUrl}${hash}`)).json()
const title = ent.metadata?.display?.title
const gj = ent.content?.find((c) => c.file === 'bin/game.js')
if (!gj) fail('entity has no bin/game.js')
const served = Buffer.from(await (await fetch(`${baseUrl}${gj.hash}`)).arrayBuffer())
const local = readFileSync(`${copy}/bin/game.js`)
const sha = (b) => createHash('sha256').update(b).digest('hex')
if (sha(served) !== sha(local)) fail('served bin/game.js differs from the copy\'s build')
const git = (c) => execSync(`git -C ${process.env.REPO} ${c}`).toString().trim()
const head = process.env.SCENE_REV ? git(`log -1 --format=%h ${process.env.SCENE_REV}`) : git('log -1 --format=%h')
const treeDirty = git('status --porcelain -- rendering/bevy-explorer/source/movement-scene') !== ''
const report = {
  url, portablesParam: encodeURIComponent(url), via, urn, hash, title, entityFiles: ent.content.length,
  gameJsBytes: served.length, gameJsSha256: sha(served), corsAllowOrigin: cors, head, treeSceneDirty: treeDirty,
  sceneRev: process.env.SCENE_REV || null, sceneSrc: process.env.SCENE_SRC || null,
  verifiedAt: new Date().toISOString(),
}
writeFileSync(out, JSON.stringify(report, null, 2))
console.log(JSON.stringify(report))
if (cors !== '*' && cors !== 'http://localhost:5173') fail(`CORS allow-origin is ${cors}: the web client cannot fetch it`)
console.log('VERIFY OK')
EOF
}

start() {
  if [ -n "$(win_pids_on_port)" ]; then echo ":$PORT is in use (pid $(win_pids_on_port)); run stop first"; exit 1; fi
  sync_copy
  echo "== build (scene src: ${SCENE_REV:-working tree at $(git -C $REPO log -1 --format=%h)})"
  (cd "$COPY" && ./node_modules/.bin/sdk-commands build --skip-install) > "$DIR/build.log" 2>&1 \
    || { tail -30 "$DIR/build.log"; echo "BUILD FAILED"; exit 1; }
  grep -q "Type checking completed without errors" "$DIR/build.log" || { tail -30 "$DIR/build.log"; echo "type check did not pass"; exit 1; }
  echo "== serve on :$PORT (log $LOG)"
  (cd "$COPY" && exec ./node_modules/.bin/sdk-commands start --port "$PORT" --no-browser --no-client --skip-build) > "$LOG" 2>&1 &
  local pid=$!
  cat "/proc/$pid/winpid" > "$PIDF" 2>/dev/null || echo "$pid" > "$PIDF"
  for _ in $(seq 1 120); do
    if curl -s -o /dev/null -f "$URL/about"; then break; fi
    if ! kill -0 "$pid" 2>/dev/null; then tail -30 "$LOG"; echo "server exited"; exit 1; fi
    sleep 1
  done
  verify
  echo "portables=$(node -e "console.log(encodeURIComponent('$URL'))")"
}

case "${1:-}" in
  start) start ;;
  stop) stop ;;
  verify) verify ;;
  status) if [ -n "$(win_pids_on_port)" ]; then echo "serving on :$PORT (pid $(win_pids_on_port))"; cat "$DIR/served.json" 2>/dev/null; else echo "not running"; fi ;;
  *) echo "usage: $0 start|stop|status|verify"; exit 2 ;;
esac

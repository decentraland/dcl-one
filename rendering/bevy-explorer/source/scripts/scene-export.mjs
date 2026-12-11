// The in-tree scenes' static exports, the one way both are made: a production build of the scene,
// then a static realm (`sdk-commands export-static`) that a build ships and the engine loads. The
// bridge scene's `export-static`, `export-web` and `export-native` package scripts and the movement
// scene's `export-web` and `export-native` run it. In node so they run under any host shell: pnpm runs
// package scripts with cmd.exe on Windows, which has no `rm -rf` or `${SCENE_BASE_URL:-../}`. Lives
// outside the scenes so their exports never pack it.
//
//   node scene-export.mjs <scene> <realm name> <destination> [--baseUrl <url>] [--commsAdapter <adapter>]
//   node scene-export.mjs <scene> --checkReact
//
// --checkReact only says whether the scene would be bundled with the React its @dcl/react-ecs loads (exit 1
// and why when not): the dev server asks before it starts a scene's live preview, which bundles the scene
// as an export does. It builds, exports and removes nothing.
//
// <scene> and <destination> are paths from the working directory. The realm is
// `<destination>/<realm name>/about` and names the one scene by its content url, `--baseUrl`
// (unset: SCENE_BASE_URL, unset or empty: `../`, which resolves beside the realm wherever it is
// served or read from). The previous export goes first, and an export refused here leaves none,
// rather than an older scene a build would ship as its own: with any of the scene's Git LFS files
// still a pointer it fails and exports nothing, and a failed build or export, or a realm that does
// not name the scene by that url, removes what it wrote.
import { spawnSync } from 'node:child_process'
import { closeSync, existsSync, openSync, readFileSync, readSync, readdirSync, realpathSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

const LFS_POINTER = 'version https://git-lfs.github.com/spec/v1'

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { baseUrl: { type: 'string' }, commsAdapter: { type: 'string' }, checkReact: { type: 'boolean' } }
})
if (positionals.length !== (values.checkReact ? 1 : 3)) {
  console.error('usage: scene-export.mjs <scene> <realm name> <destination> [--baseUrl <url>] [--commsAdapter <adapter>]\n' +
    '       scene-export.mjs <scene> --checkReact')
  process.exit(2)
}
const [scene, realm] = [resolve(positionals[0]), positionals[1]]
const destination = values.checkReact ? null : resolve(positionals[2])
const baseUrl = values.baseUrl ?? (process.env.SCENE_BASE_URL || '../')

/** The files under `dir` that are Git LFS pointers, not the bytes they stand for, outside its
 *  dependencies and build output. */
function lfsPointers(dir) {
  const found = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const file = join(dir, entry.name)
    if (entry.isDirectory()) {
      if (!['node_modules', 'bin'].includes(entry.name)) found.push(...lfsPointers(file))
      continue
    }
    if (!entry.isFile()) continue
    const head = Buffer.alloc(LFS_POINTER.length)
    const fd = openSync(file, 'r')
    try {
      readSync(fd, head, 0, head.length, 0)
    } finally {
      closeSync(fd)
    }
    if (head.toString('latin1') === LFS_POINTER) found.push(file)
  }
  return found
}

/** The scene urn of an exported realm document, which must name one scene by the content url it
 *  was exported with (sdk-commands ends that url with a slash). */
function sceneUrn(about) {
  const urns = JSON.parse(about).configurations?.scenesUrn
  const content = baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`
  const named = Array.isArray(urns) && urns.length === 1 ? /^urn:decentraland:entity:baf[a-z2-7]+\?=&baseUrl=(.*)$/.exec(urns[0]) : null
  if (named?.[1] !== content) {
    throw new Error(`the exported realm must name one scene with the content url ${content}: ${JSON.stringify(urns)}`)
  }
  return urns[0]
}

class CommandFailed extends Error {
  constructor(status) {
    super(`sdk-commands exited with ${status}`)
    this.status = status
  }
}

/** Runs the scene's sdk-commands bin with this node: npx is npx.cmd on Windows. The scenes link the
 *  SDK in this repository (library/js-sdk-toolchain), whose commands are there once it is built. */
function sdk(...args) {
  const commands = join(scene, 'node_modules/@dcl/sdk-commands')
  const { bin } = JSON.parse(readFileSync(join(commands, 'package.json'), 'utf8'))
  const script = join(commands, typeof bin === 'string' ? bin : bin['sdk-commands'])
  if (!existsSync(script)) {
    throw new Error(`${script} is missing: install and build the SDK first (python3 apps/bevy-explorer/scene-sdk.py, from the repository root)`)
  }
  const run = spawnSync(process.execPath, [script, ...args], { cwd: scene, stdio: 'inherit' })
  if (run.error) throw run.error
  if (run.status !== 0) throw new CommandFailed(run.status ?? 1)
}

/** sdk-commands bundles a scene with the React it finds from the scene's folder upwards. A scene that
 *  uses @dcl/react-ecs has to be bundled with the React that package loads, which its reconciler is
 *  built for: this stops an export, or a live preview, that would take another copy (the HUD's sits
 *  above the bridge scene). */
function checkReact() {
  const fromScene = createRequire(join(scene, 'package.json'))
  let bundled, expected
  try {
    bundled = fromScene.resolve('react')
    expected = createRequire(realpathSync(fromScene.resolve('@dcl/react-ecs'))).resolve('react')
  } catch (error) {
    // a scene with no React to find, or without @dcl/react-ecs, has nothing to compare
    if (error.code === 'MODULE_NOT_FOUND') return
    throw error
  }
  if (realpathSync(bundled) !== realpathSync(expected)) {
    throw new Error(`the scene would be bundled with the React at ${bundled}, and its @dcl/react-ecs loads ${expected}: ` +
      'name that one as `react` in the package.json of the scene')
  }
}

if (values.checkReact) {
  try {
    checkReact()
  } catch (error) {
    console.error(error.message)
    process.exit(1)
  }
  process.exit(0)
}
rmSync(destination, { recursive: true, force: true })
// An export of pointers loads as a scene without its animations, sounds or thumbnail.
const pointers = lfsPointers(scene)
if (pointers.length > 0) {
  const include = relative(fileURLToPath(new URL('../../../../', import.meta.url)), scene).replaceAll('\\', '/')
  console.error(`Git LFS pointers instead of assets (git lfs pull --include "${include}/**"):`)
  for (const file of pointers) console.error(`  ${relative(scene, file)}`)
  process.exit(1)
}
try {
  checkReact()
  sdk('build', '--production', '--skip-install')
  const comms = values.commsAdapter == null ? [] : ['--commsAdapter', values.commsAdapter]
  sdk('export-static', '--destination', destination, '--realmName', realm, '--baseUrl', baseUrl, ...comms)
  console.log(sceneUrn(readFileSync(join(destination, realm, 'about'), 'utf8')))
} catch (error) {
  // a refused export goes too: the native file-realm loader ignores its baseUrl and would load it
  rmSync(destination, { recursive: true, force: true })
  if (error instanceof CommandFailed) process.exit(error.status)
  throw error
}

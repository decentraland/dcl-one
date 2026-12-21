// The signing step uploads an already built project.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { appendFileSync, copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { build, catalogue, chooseVersion, current, home, publishIfNeeded, readJson, receipt, snapshotIntegrity, stage, verifyRelease } from './scenes.mjs'

const { GITHUB_OUTPUT, RUNNER_TEMP, REVISION, WORLD, SCENE, VERSION, SDK_REVISION } = process.env
const output = (key, value) => appendFileSync(GITHUB_OUTPUT, key + '=' + value + '\n')
const scenes = catalogue()
const scene = scenes.find(s => s.id === SCENE)
const command = process.argv[2]
if (command === 'check') {
  console.log('Checked ' + scenes.length + ' scene manifests')
} else if (command === 'build') {
  assert(RUNNER_TEMP, 'Set RUNNER_TEMP to an empty output directory')
  const ids = process.argv.slice(3)
  for (const id of ids) assert(scenes.some(s => s.id === id), 'Unknown scene ' + id)
  for (const item of scenes) {
    if (!ids.length || ids.includes(item.id)) {
      build(stage(item, RUNNER_TEMP, WORLD || 'example.dcl.eth', REVISION || 'local'))
    }
  }
} else if (command === 'pin') {
  const pkg = readJson(join(home, 'package.json'))
  const version = chooseVersion({ fallback: VERSION })
  const frozen = pkg.devDependencies['@dcl/sdk'] === version
  for (const name of ['@dcl/sdk', '@dcl/sdk-commands']) pkg.devDependencies[name] = version
  writeFileSync(join(home, 'package.json'), JSON.stringify(pkg, null, 2) + '\n')
  output('resolve', String(!frozen))
} else if (command === 'verify') {
  verifyRelease(readFileSync(join(home, 'pnpm-lock.yaml'), 'utf8'), VERSION, JSON.parse(process.env.INTEGRITY))
} else if (command === 'prepare') {
  assert(scene && REVISION && WORLD && VERSION)
  const version = chooseVersion({ fallback: VERSION })
  const built = readJson(join(RUNNER_TEMP, 'bundle', 'package.json'))
  assert.equal(built.devDependencies['@dcl/sdk'], version, 'Bundle SDK differs from plan')
  const integrity = snapshotIntegrity(version, SDK_REVISION, JSON.parse(process.env.INTEGRITY || 'null'))
  const dir = stage(scene, RUNNER_TEMP, WORLD, REVISION, { version, sdkRevision: SDK_REVISION || undefined, integrity })
  // Only the compiled entry crosses from the build job into the trusted project.
  mkdirSync(join(dir, 'bin'))
  copyFileSync(join(RUNNER_TEMP, 'bundle', scene.metadata.main), join(dir, scene.metadata.main))
} else if (command === 'publish') {
  assert(scene && REVISION && WORLD && process.env.DCL_PRIVATE_KEY, 'Missing deployment settings')
  const dir = join(RUNNER_TEMP, scene.id)
  const metadata = readJson(join(dir, 'scene.json'))
  assert.equal(metadata.worldConfiguration.name, WORLD)
  assert.equal(metadata.sdkSceneRevision, REVISION)
  assert.equal(metadata.sdkVersion, VERSION)
  const verify = async (preflight = false) => {
    const entry = await current(scene, WORLD)
    const confirmed = receipt(scene, WORLD, entry, REVISION, metadata.sdkVersion, metadata)
    if (preflight && !confirmed) {
      assert.equal(entry?.entityId ?? '', process.env.PREVIOUS_ENTITY, 'World changed since planning')
    }
    return confirmed
  }
  const result = await publishIfNeeded(verify, () => {
    execFileSync(process.execPath, [join(home, 'node_modules/@dcl/sdk-commands/dist/index.js'),
      'deploy', '--target-content', 'https://dcl.dev/worlds-content-server', '--multi-scene', '--skip-build'],
      { cwd: dir, stdio: 'inherit' })
  })
  writeFileSync(join(RUNNER_TEMP, 'deployment.json'), JSON.stringify(result, null, 2) + '\n')
  const link = '[' + scene.id + '](' + result.url + ') · SDK ' + result.version
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, link + '\n')
  output('link', link)
} else {
  throw new Error('Expected check, pin, verify, build, prepare or publish')
}

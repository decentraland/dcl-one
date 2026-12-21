// The signing step uploads an already built project.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { appendFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { build, catalogue, chooseVersion, current, home, publishIfNeeded, readJson, receipt, select, stage } from './scenes.mjs'

const { GITHUB_OUTPUT, RUNNER_TEMP, REVISION, WORLD, SCENE } = process.env
const output = (key, value) => appendFileSync(GITHUB_OUTPUT, key + '=' + value + '\n')
const scenes = catalogue()
const scene = scenes.find(s => s.id === SCENE)
const command = process.argv[2]
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim()

if (command === 'check') {
  console.log('Checked ' + scenes.length + ' scene manifests')
} else if (command === 'plan') {
  const base = process.env.BASE
  assert(/^[0-9a-f]{40}$/.test(base))
  const files = git('diff', '--name-only', '--no-renames', '-z', base, 'HEAD').split('\0')
  const changed = select(scenes, files, process.env.GITHUB_EVENT_NAME)
  output('ids', JSON.stringify(changed.map(s => s.id)))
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
  assert(scene)
  const existing = await current(scene, WORLD)
  const pkg = readJson(join(home, 'package.json'))
  const version = chooseVersion({
    revision: REVISION,
    existing,
    releaseFiles: process.env.GITHUB_EVENT_NAME === 'workflow_run' ? readdirSync(join(RUNNER_TEMP, 'release')) : null,
    fallback: pkg.devDependencies['@dcl/sdk']
  })
  const frozen = pkg.devDependencies['@dcl/sdk'] === version
  for (const name of ['@dcl/sdk', '@dcl/sdk-commands']) pkg.devDependencies[name] = version
  writeFileSync(join(home, 'package.json'), JSON.stringify(pkg, null, 2) + '\n')
  output('lock', frozen ? '--frozen-lockfile' : '--no-frozen-lockfile')
} else if (command === 'publish') {
  assert(scene && REVISION && WORLD && process.env.DCL_PRIVATE_KEY, 'Missing deployment settings')
  const dir = join(RUNNER_TEMP, scene.id)
  const metadata = readJson(join(dir, 'scene.json'))
  assert.equal(metadata.worldConfiguration.name, WORLD)
  assert.equal(metadata.sdkSceneRevision, REVISION)
  const verify = async () => receipt(scene, WORLD, await current(scene, WORLD), REVISION, metadata.sdkVersion)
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
  throw new Error('Expected check, plan, pin, build or publish')
}

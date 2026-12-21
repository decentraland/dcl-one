// Run only on main. Scene push titles retain the full range of a multi-commit push.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { appendFileSync, mkdtempSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { catalogue, chooseVersion, current, home, readJson, schedule } from './scenes.mjs'

const { GITHUB_REPOSITORY, GITHUB_EVENT_PATH, GITHUB_OUTPUT, RUNNER_TEMP, WORLD } = process.env
const event = readJson(GITHUB_EVENT_PATH)
const run = (command, ...args) => execFileSync(command, args, { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }).trimEnd()
const git = (...args) => run('git', '-c', 'credential.helper=!gh auth git-credential', ...args)

function pushes(workflow) {
  const endpoint = 'repos/' + GITHUB_REPOSITORY + '/actions/workflows/' + workflow + '.yml/runs'
  const rows = run('gh', 'api', '--paginate', endpoint + '?event=push&branch=main&per_page=100',
    '--jq', '.workflow_runs[] | {id,run_number,head_sha,display_title,conclusion} | @json')
  return rows ? rows.split('\n').map(line => JSON.parse(line)).sort((a, b) => b.run_number - a.run_number) : []
}

const scenes = catalogue()
const pushesByScene = pushes('sdk-scenes')
const releases = pushes('sdk-release')
const revision = git('rev-parse', 'HEAD')
const files = new Map()
function changed(push) {
  const base = /^Scene changes since ([0-9a-f]{40})$/.exec(push.display_title)?.[1]
  const sha = push.head_sha
  assert(base && /^[0-9a-f]{40}$/.test(sha), 'Missing scene push range')
  if (!files.has(sha)) {
    git('fetch', '--depth=1', '--no-tags', '--filter=blob:none', 'origin', base, sha)
    files.set(sha, git('diff', '--name-only', '--no-renames', '-z', base, sha).split('\0'))
  }
  return files.get(sha)
}

const jobs = schedule(scenes, pushesByScene, releases, event, changed)
const versions = new Map()
const matrix = []
for (const { scene, source, mixed, release } of jobs) {
  const path = ':tooling/sdk-scenes/scenes/' + scene.id
  assert.equal(git('rev-parse', source + path), git('rev-parse', revision + path), 'Main changed during selection')
  const existing = await current(scene, WORLD)
  const active = existing?.entity.metadata
  const sdkRevision = release?.head_sha || active?.sdkReleaseRevision
  assert(!sdkRevision || /^[0-9a-f]{40}$/.test(sdkRevision), 'Invalid release revision')
  if (release && active?.sdkReleaseRevision !== sdkRevision && !versions.has(sdkRevision)) {
    const dir = mkdtempSync(join(RUNNER_TEMP, 'sdk-'))
    run('gh', 'run', 'download', String(release.id), '--name', 'sdk-packages-' + sdkRevision, '--dir', dir)
    versions.set(sdkRevision, chooseVersion({ revision: sdkRevision, releaseFiles: readdirSync(dir) }))
  }
  const version = versions.get(sdkRevision) ?? chooseVersion({
    existing, fallback: readJson(join(home, 'package.json')).devDependencies['@dcl/sdk']
  })
  matrix.push({ scene: scene.id, source, mixed, version, sdkRevision })
}
appendFileSync(GITHUB_OUTPUT, 'revision=' + revision + '\ninclude=' + JSON.stringify(matrix) + '\n')

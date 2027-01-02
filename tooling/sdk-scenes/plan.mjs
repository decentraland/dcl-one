// Run only on main. Scene push titles retain the full range of a multi-commit push.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { appendFileSync, mkdtempSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { candidates, catalogue, chooseVersion, covered, current, home, readJson, releaseIntegrity, schedule, snapshotIntegrity } from './scenes.mjs'

const { GITHUB_REPOSITORY, GITHUB_EVENT_PATH, GITHUB_OUTPUT, RUNNER_TEMP, WORLD } = process.env
const event = readJson(GITHUB_EVENT_PATH)
const run = (command, ...args) => execFileSync(command, args, { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }).trimEnd()
const git = (...args) => run('git', '-c', 'credential.helper=!gh auth git-credential', ...args)

// Cache pages within one plan. Most events need only the newest page.
function history(workflow, sha) {
  const endpoint = 'repos/' + GITHUB_REPOSITORY + '/actions/workflows/' + workflow + '.yml/runs'
  const query = '?event=push&branch=main&per_page=100' + (sha ? '&head_sha=' + sha : '')
  const pages = []
  return {
    *[Symbol.iterator]() {
      for (let page = 1; ; page++) {
        if (!pages[page]) {
          const rows = run('gh', 'api', endpoint + query + '&page=' + page,
            '--jq', '.workflow_runs[] | {id,run_number,head_sha,display_title,conclusion} | @json')
          pages[page] = rows ? rows.split('\n').map(line => JSON.parse(line)).sort((a, b) => b.run_number - a.run_number) : []
        }
        yield* pages[page]
        if (pages[page].length < 100) return
        assert(page < 10, workflow + ' reached the 1,000-run history limit before finding the scene pin')
      }
    }
  }
}

const scenes = catalogue()
const pushes = history('sdk-scenes')
const releases = history('sdk-release')
const revision = git('rev-parse', 'HEAD')
const files = new Map()
const before = push => /^Scene changes since ([0-9a-f]{40})$/.exec(push.display_title)?.[1]
function changed(push) {
  const base = before(push)
  const sha = push.head_sha
  assert(base && /^[0-9a-f]{40}$/.test(sha), 'Missing scene push range')
  if (!files.has(sha)) {
    git('fetch', '--depth=1', '--no-tags', '--filter=blob:none', 'origin', base, sha)
    files.set(sha, git('diff', '--name-only', '--no-renames', '-z', base, sha).split('\0'))
  }
  return files.get(sha)
}

function introduced(push, scene) {
  return !git('ls-tree', before(push), '--', 'tooling/sdk-scenes/scenes/' + scene.id)
}

let failed = false
function report(label, error) {
  failed = true
  console.error('Cannot plan ' + label + ': ' + error.message)
}

const selected = new Set()
if (event.workflow_run) {
  for (const sha of covered(releases, event.workflow_run)) {
    try {
      const [push] = history('sdk-scenes', sha)
      if (push) candidates(scenes, changed(push), true).forEach(scene => selected.add(scene))
    } catch (error) {
      report(sha, error)
    }
  }
} else {
  const push = { head_sha: event.after, display_title: 'Scene changes since ' + event.before }
  candidates(scenes, changed(push), false).forEach(scene => selected.add(scene))
}

const versions = new Map()
const matrix = []
async function plan(scene) {
  const existing = await current(scene, WORLD)
  const active = existing?.entity.metadata
  const job = schedule(scene, pushes, releases, event, changed, active, introduced)
  if (!job) return
  const { source, mixed, release } = job
  if (!files.has(source)) git('fetch', '--depth=1', '--no-tags', '--filter=blob:none', 'origin', source)
  const path = ':tooling/sdk-scenes/scenes/' + scene.id
  assert.equal(git('rev-parse', source + path), git('rev-parse', revision + path), 'Main changed during selection')
  const sdkRevision = release?.head_sha || active?.sdkReleaseRevision
  assert(!sdkRevision || /^[0-9a-f]{40}$/.test(sdkRevision), 'Invalid release revision')
  if (release && active?.sdkReleaseRevision !== sdkRevision && !versions.has(sdkRevision)) {
    const dir = mkdtempSync(join(RUNNER_TEMP, 'sdk-'))
    try {
      run('gh', 'run', 'download', String(release.id), '--name', 'sdk-packages-' + sdkRevision, '--dir', dir)
    } catch (error) {
      throw new Error('Cannot read SDK artifact for ' + sdkRevision + ' (seven-day retention). ' + error.message)
    }
    const version = chooseVersion({ revision: sdkRevision, releaseFiles: readdirSync(dir) })
    versions.set(sdkRevision, { version, integrity: releaseIntegrity(dir, version) })
  }
  const snapshot = release && active?.sdkReleaseRevision !== sdkRevision ? versions.get(sdkRevision) : undefined
  const version = snapshot?.version ?? chooseVersion({
    existing, fallback: readJson(join(home, 'package.json')).devDependencies['@dcl/sdk']
  })
  const integrity = snapshotIntegrity(version, sdkRevision, snapshot?.integrity ?? active?.sdkReleaseIntegrity)
  matrix.push({ scene: scene.id, source, mixed, version, sdkRevision, integrity, previous: existing?.entityId })
}
for (const scene of selected) {
  try {
    await plan(scene)
  } catch (error) {
    report(scene.id, error)
  }
}
appendFileSync(GITHUB_OUTPUT, 'failed=' + failed + '\nrevision=' + revision + '\ninclude=' + JSON.stringify(matrix) + '\n')

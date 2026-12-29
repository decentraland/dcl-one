// Gets the CI Web build the hunt plays, once, into the ignored build folder.
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

const REPO = 'decentraland/dcl-one'
const RUN = '52361042495'
const ARTIFACT = '18079541698'
const REVISION = '3bdd25a2644046fd6ae845d53c4ddf534ac237dd'
const NAME = `bevy-explorer-web-${REVISION}`
const PAGE = `https://github.com/${REPO}/actions/runs/${RUN}`
const GONE = `The build has expired on GitHub (${PAGE}).
Ask for an unpacked copy and start with --app <its folder>, or pin a new CI run of this branch in download.mjs.`

function gh(args, stdio) {
  const run = spawnSync('gh', args, { encoding: 'utf8', stdio })
  if (run.error?.code === 'ENOENT') throw Error('The GitHub CLI is missing. Install it from https://cli.github.com, then run: gh auth login')
  if (run.error) throw run.error
  return run
}

export async function explorer(folder) {
  const app = join(folder, 'explorer')
  const done = join(folder, 'explorer.txt') // written last: a stopped download starts again
  if (existsSync(done) && (await readFile(done, 'utf8')).trim() === REVISION && existsSync(join(app, 'app.html'))) return app

  const found = gh(['api', `repos/${REPO}/actions/artifacts/${ARTIFACT}`])
  if (/HTTP (404|410)/.test(found.stderr)) throw Error(GONE)
  if (found.status) throw Error(`GitHub did not answer. Check: gh auth status\n${found.stderr.trim()}`)
  const artifact = JSON.parse(found.stdout)
  if (artifact.expired) throw Error(GONE)

  console.log(`Downloading the Explorer build, once:
  name    ${artifact.name}
  size    ${Math.round(artifact.size_in_bytes / 1e6)} MB, about 260 MB unpacked
  source  ${PAGE}
  to      ${app}`)
  for (const path of [done, app]) await rm(path, { recursive: true, force: true })
  const { status } = gh(['run', 'download', RUN, '--repo', REPO, '--name', NAME, '--dir', app], 'inherit')
  if (status) throw Error('The download failed. Run the same command to try again.')
  const { revision } = JSON.parse(await readFile(join(app, 'build-info.json'), 'utf8'))
  if (revision !== REVISION) throw Error(`Expected build ${REVISION}, got ${revision}`)
  await writeFile(done, REVISION + '\n')
  return app
}

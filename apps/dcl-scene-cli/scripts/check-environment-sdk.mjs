#!/usr/bin/env node
// Whether the vendored archive's environment bindings are generated from the SDK sources on disk.
// refresh-environment-sdk.mjs records, inside the archive, the sha256 of the part it uses of each
// generated SDK source it reads (environment-sdk-sources.mjs) and of each archive entry it writes.
// A source that is missing or whose used part has other bytes means the refresh has to run again;
// an entry with other bytes than its record means the archive was changed without the refresh.
//
//   check-environment-sdk.mjs [ARCHIVE [SOURCES]]   exits 1 and names each source and entry that differs
//
// The generated sources exist once the SDK is built (make build in library/js-sdk-toolchain).
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { used } from './environment-sdk-sources.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..')
const MANIFEST = 'node_modules/@dcl/sdk/prebuilt/environment-bindings.json'
// The archive's record, and the sha256 of each entry the record names that the archive holds.
const READ = `
import hashlib, json, sys, zipfile
archive = zipfile.ZipFile(sys.argv[1])
record = json.loads(archive.read(sys.argv[2]))
held = set(archive.namelist())
entries = {name: hashlib.sha256(archive.read(name)).hexdigest() for name in record.get('changedFiles', {}) if name in held}
json.dump({'record': record, 'entries': entries}, sys.stdout)
`

const archive = path.resolve(process.argv[2] ?? path.join(root, 'apps/dcl-scene-cli/src/vendor/node_modules.zip'))
const sources = path.resolve(process.argv[3] ?? path.join(root, 'library/js-sdk-toolchain/packages/@dcl/ecs/src'))
const { record, entries } = JSON.parse(execFileSync('python3', ['-c', READ, archive, MANIFEST], { maxBuffer: 1 << 24 }))
const recordedSources = Object.entries(record.generatedSources ?? {}).sort()
const recordedEntries = Object.entries(record.changedFiles ?? {}).sort()
const stale = []
if (!recordedSources.length) stale.push('the archive records no generated SDK source')
for (const [relative, expected] of recordedSources) {
  let text
  try {
    text = readFileSync(path.join(sources, relative), 'utf8')
  } catch {
    stale.push(`${relative}: missing`)
    continue
  }
  let found
  try {
    found = createHash('sha256').update(used(relative, text)).digest('hex')
  } catch (error) {
    stale.push(`${relative}: ${error.message}`)
    continue
  }
  if (found !== expected) stale.push(`${relative}: sha256 ${found}, the archive records ${expected}`)
}
if (!recordedEntries.length) stale.push('the archive records no entry the refresh wrote')
for (const [name, expected] of recordedEntries) {
  if (!(name in entries)) stale.push(`${name}: not in the archive`)
  else if (entries[name] !== expected) stale.push(`${name}: the entry has sha256 ${entries[name]}, the archive records ${expected}`)
}
if (stale.length) {
  console.error(`${archive} is not what the refresh writes from the SDK sources in ${sources}:`)
  for (const line of stale) console.error(`  ${line}`)
  console.error('Build the SDK, install rendering/bevy-explorer/source/react-web, run `node apps/dcl-scene-cli/scripts/refresh-environment-sdk.mjs`,')
  console.error('then `UPDATE_GOLDEN=1 cargo test -p dcl-scene-cli --test golden` (the goldens hold the sha256 of the archive), and commit the archive and the goldens.')
  process.exit(1)
}
console.log(`The archive is generated from the ${recordedSources.length} SDK sources it records and holds the ${recordedEntries.length} entries it records`)

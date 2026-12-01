import assert from 'node:assert/strict'
import {copyFile, mkdir, readFile, rename, writeFile} from 'node:fs/promises'
import {join} from 'node:path'

const [timings, curveFile, output] = process.argv.slice(2)
assert(timings && curveFile && output, 'Pass existing timing directory, native rich curve JSON, and destination directory')
const [base, rich] = await Promise.all([
  readFile(join(timings, 'clip-timing.json'), 'utf8').then(JSON.parse),
  readFile(curveFile, 'utf8').then(JSON.parse),
])
for (const [asset, clip] of Object.entries(base)) {
  const keyed = rich[asset]
  assert(keyed && typeof keyed.loop === 'boolean', 'Native rich curve export did not include ' + asset)
  clip.loop = keyed.loop
  clip.curves = keyed.curves
  clip.phaseCurve = clip.curves.phase ?? []
}
await mkdir(output, {recursive: true})
const pendingMetadata = join(output, `clip-timing.${process.pid}.tmp`)
const pendingTracks = join(output, `root-tracks.${process.pid}.tmp`)
await Promise.all([
  copyFile(join(timings, 'root-tracks.bin'), pendingTracks),
  writeFile(pendingMetadata, JSON.stringify(base)),
])
await rename(pendingTracks, join(output, 'root-tracks.bin'))
await rename(pendingMetadata, join(output, 'clip-timing.json'))

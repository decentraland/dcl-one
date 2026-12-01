import assert from 'node:assert/strict'
import {copyFile, mkdir, readFile, writeFile} from 'node:fs/promises'
import {dirname, join, resolve} from 'node:path'

const [action, ...args] = process.argv.slice(2)
const traversal = 'PSD Locomotion Traversal Transitions'
const json = async path => JSON.parse(await readFile(path, 'utf8'))
const save = (path, data) => writeFile(path, JSON.stringify(data))
const isJump = path => path?.includes('/Animations/Jump/')

function neededClips(meta, bank) {
  const chooserPaths = meta.chooser.tables.flatMap(table => [
    ...table.rows.filter(row => !row.disabled).map(row => row.path), table.fallback?.path,
  ])
  return [...new Set([...bank.assets.map(asset => asset.path), ...chooserPaths].filter(isJump))].sort()
}

if (action === 'request') {
  const [base, index, requestFile] = args
  assert(requestFile, 'Pass the live bank, stock index and new export request path')
  const [meta, bank] = await Promise.all([
    json(join(base, 'manifest.json')), json(join(index, traversal + '.json')),
  ])
  const assets = neededClips(meta, bank)
  assert(assets.some(path => path.endsWith('.M_Relaxed_Jump_Loop_Fall')), 'Missing stock fall loop')
  await mkdir(dirname(requestFile), {recursive: true})
  await save(requestFile, {assets, exportMesh: false, runtimePoses: true})
  console.log(`${assets.length} stock jump and landing sequences requested`)
} else if (action === 'timings') {
  const [clips, requestFile] = args
  assert(requestFile, 'Pass the raw clip manifest path and a new timing export request path')
  // The standalone stock Mover plays these sequences on a 30 Hz curve grid.
  await save(requestFile, {timingForClips: resolve(clips), rootTracks: true, runtimeCurveHz: 30})
} else if (action === 'combine') {
  const [base, index, addClips, addTiming, output] = args
  assert(output, 'Pass the live bank, stock index, packed air clips, air timings and an isolated output directory')
  assert(resolve(base) !== resolve(output), 'Preserve the existing live bank')
  const [meta, bank, extra, sourceTiming, existingPoses, addedPoses, existingTracks, addedTracks] = await Promise.all([
    json(join(base, 'manifest.json')), json(join(index, traversal + '.json')),
    json(join(addClips, 'clips.json')), json(join(addTiming, 'clip-timing.json')),
    readFile(join(base, 'clips.bin')), readFile(join(addClips, 'clips.bin')),
    readFile(join(base, 'root-tracks.bin')), readFile(join(addTiming, 'root-tracks.bin')),
  ])
  assert(!meta.air && !meta.banks.some(({database}) => database === bank.database), 'Base must be the ground-only bank')
  const pose = meta.clips
  assert.deepEqual(extra.bones, pose.bones, 'Mismatched stock skeleton')
  assert.deepEqual(extra.parents, pose.parents, 'Mismatched stock skeleton hierarchy')
  assert.equal(extra.rate, pose.rate, 'Air clips must use the existing packed clip sample rate')
  assert.equal(extra.encoding.format, 'i16')
  assert.equal(pose.encoding.format, 'i16')
  assert.deepEqual(extra.clips.map(({path}) => path).sort(), neededClips(meta, bank), 'Missing authored Jump assets')
  assert(extra.blendSpaces.length === 0, 'Expected sequence-only Jump assets')
  const stride = 14 * pose.bones.length
  assert.equal(existingPoses.length, stride * pose.clips.reduce((total, clip) => total + clip.count, 0))
  assert.equal(addedPoses.length, stride * extra.clips.reduce((total, clip) => total + clip.count, 0))
  assert(existingTracks.length % 28 === 0 && addedTracks.length % 28 === 0, 'Malformed root transform buffer')
  const poseOffset = existingPoses.length / stride
  const rootOffset = existingTracks.length / 28
  const groundPositionQuantizers = pose.encoding.positionQuantizers ?? [pose.encoding.positionStepCm]
  const airPositionQuantizers = extra.encoding.positionQuantizers ?? [extra.encoding.positionStepCm]
  const sharedPositionStep = !pose.encoding.positionQuantizers && !extra.encoding.positionQuantizers &&
    pose.encoding.positionStepCm === extra.encoding.positionStepCm
  if (!sharedPositionStep) pose.encoding.positionQuantizers = [...groundPositionQuantizers, ...airPositionQuantizers]
  for (const clip of extra.clips) {
    assert(!meta.timing[clip.path], 'Duplicate stock clip ' + clip.path)
    const timing = sourceTiming[clip.path]
    assert(timing?.rootTrack && (timing.rootTrack.first + timing.rootTrack.count) * 28 <= addedTracks.length,
      'Missing native root track ' + clip.path)
    assert(!timing.notifies.some(notify => notify.unresolvedEarlyTransition), 'Unresolved native notify ' + clip.path)
    timing.rootTrack.first += rootOffset
    meta.timing[clip.path] = timing
    pose.clips.push({...clip, first: clip.first + poseOffset,
      ...(!sharedPositionStep && {positionQuantizer: groundPositionQuantizers.length + (clip.positionQuantizer ?? 0)})})
  }
  for (const table of meta.chooser.tables) {
    for (const row of [...table.rows,table.fallback]) {
      if (row?.path && !row.bank && isJump(row.path) && sourceTiming[row.path]?.loop)
        row.settings = {...row.settings, forceLoop:true}
    }
  }
  const existingBankCount = meta.banks.length
  meta.banks.push(bank)
  meta.air = {heavyLandingSpeedCm: -500}
  await mkdir(output, {recursive: true})
  const copying = []
  for (let i = 0; i < existingBankCount; i++) {
    const name = `bank-${i}.f32`
    copying.push(copyFile(join(base, name), join(output, name)))
    if (meta.banks[i].pca) {
      const pca = `bank-${i}.pca.f32`
      copying.push(copyFile(join(base, pca), join(output, pca)))
    }
  }
  copying.push(copyFile(join(index, traversal + '.f32'), join(output, `bank-${existingBankCount}.f32`)))
  if (bank.pca) copying.push(copyFile(join(index, traversal + '.pca.f32'), join(output, `bank-${existingBankCount}.pca.f32`)))
  await Promise.all([
    ...copying,
    writeFile(join(output, 'clips.bin'), Buffer.concat([existingPoses, addedPoses])),
    writeFile(join(output, 'root-tracks.bin'), Buffer.concat([existingTracks, addedTracks])),
  ])
  await save(join(output, 'manifest.json'), meta)
  console.log(`${extra.clips.length} stock sequences and ${bank.poses} native poses appended`)
} else {
  throw new Error('Choose request, timings, or combine')
}

import assert from 'node:assert/strict'
import { readFile, readdir, access, open } from 'node:fs/promises'
import { join } from 'node:path'

// Read the manifests used to record the Unity runs. A scenario id alone
// does not identify a recording: spawn, target fps and repeat also matter.
export async function locomotionCases(root) {
  const cases = []
  async function rows(file) {
    return (await readFile(file, 'utf8')).split(/\r?\n/).filter(s => s.trim() && !s.startsWith('#')).map(s => s.trim().split('\t'))
  }
  async function add(suite, group, folder, recordings, xyz, start = 'still') {
    for (const file of (await readdir(folder)).filter(f => f.endsWith('.json')).sort()) {
      const scenario = JSON.parse(await readFile(join(folder, file), 'utf8'))
      const { id, fps, camera_yaw } = scenario
      assert(/^[\w.-]+$/.test(id) && fps > 0 && Array.isArray(scenario.events))
      const stem = id + '__fps' + fps
      const spawn = [...xyz.split(',').map(Number), camera_yaw]
      assert(spawn.length === 4 && spawn.every(Number.isFinite))
      const unity = [1, 2].map(r => join(recordings, stem + '__r' + r + '.jsonl'))
      await Promise.all(unity.map(f => access(f)))
      cases.push({ suite, group, scenario, stem, spawn, start, unity })
    }
  }
  const flat = join(root, 'flat-2040')
  const animation = join(root, 'traces/unity-anim-9d292c3-unscaled')
  for (const [suite, group, xyz] of await rows(join(flat, 'spawns.tsv'))) {
    await add(suite, group, join(flat, 'suites', suite), join(root, 'traces/unity-2040', group, 'unity'), xyz)
  }
  await add('anim-horizontal', 'animation', join(root,'scenarios-anim-h'), join(animation,'horizontal/unity'), '64,0,64')
  await add('anim-jump', 'animation', join(root,'scenarios-jump'), join(animation,'jump/unity'), '64,0,64')
  await add('anim-dj', 'animation', join(flat,'suites/dj-core'), join(animation,'dj/unity'), '64,0,52')
  for (const group of ['ledge', 'slopes', 'stairs', 'wall', 'hard-landing']) {
    const dir = join(root, 'scenarios-geo', group)
    for (const [sub, xyz, start] of await rows(join(dir, 'spawns.tsv'))) {
      await add(group + '/' + sub, group, join(dir, sub), join(root, 'traces/geo-unity', group, sub, 'unity'), xyz, start)
      if (sub === 'h10' && ['ledge','hard-landing'].includes(group)) {
        await add('anim-' + group, 'animation', join(dir, sub), join(animation,'geo',group,sub,'unity'), xyz, start)
      }
    }
  }
  return cases
}

export function selectCases(cases, selector, ids) {
  const names = selector.split(',')
  const matches = (name, row) => name === 'all' || name === row.suite || name === row.group ||
    (name === 'flat' && ['h', 'jump', 'dj'].includes(row.group)) ||
    (name === 'geometry' && row.suite.includes('/'))
  for (const name of names) assert(cases.some(row => matches(name, row)), 'Unknown locomotion suite ' + name)
  const selected = cases.filter(row => names.some(name => matches(name, row)))
  for (const id of ids ?? []) assert(selected.some(row => row.scenario.id === id), 'Unknown scenario ' + id)
  return selected.filter(row => !ids || ids.includes(row.scenario.id))
}

export function checkHeader(header, row, repeat) {
  assert.equal(header.scenario, row.scenario.id)
  assert.equal(header.fps_target, row.scenario.fps)
  assert.equal(header.extra.repeat, repeat)
  assert.deepEqual(header.extra.scene_base_parcel, [20, 40])
  assert.deepEqual(header.extra.spawn, row.spawn.slice(0, 3))
  assert.equal(header.extra.spawn_yaw, row.spawn[3])
  assert.equal(header.extra.duration, row.scenario.duration)
  assert.equal(header.seed, row.scenario.seed)
  assert.equal(header.extra.camera_yaw, row.scenario.camera_yaw)
  assert.equal(header.extra.settle, row.scenario.settle)
}

export async function auditOracles(cases) {
  for (const row of cases) {
    for (const [i, file] of row.unity.entries()) {
      const handle = await open(file)
      try {
        const bytes = Buffer.alloc(16384)
        const { bytesRead } = await handle.read(bytes)
        const line = bytes.subarray(0, bytesRead).toString().split('\n')[0]
        checkHeader(JSON.parse(line), row, i + 1)
      } catch (error) {
        throw new Error(file, { cause: error })
      } finally {
        await handle.close()
      }
    }
  }
}

// Sample the Unity trajectory at the actual Bevy frame times. Relative
// displacement removes the different standing heights of the two avatars.
export function trajectoryErrors(unity, bevy) {
  const angle = degrees => ((degrees % 360) + 540) % 360 - 180
  let cursor = 0, samples = 0, planar = 0, vertical = 0, heading = 0
  for (const frame of bevy) {
    if (frame.t < unity[0].t || frame.t > unity.at(-1).t) continue
    while (cursor+1 < unity.length && unity[cursor+1].t < frame.t) cursor++
    const a = unity[cursor], b = unity[Math.min(cursor+1, unity.length-1)]
    const mix = b.t === a.t ? 0 : (frame.t-a.t)/(b.t-a.t)
    const delta = frame.pos.map((value, axis) => value - bevy[0].pos[axis] -
      (a.pos[axis] + mix*(b.pos[axis]-a.pos[axis]) - unity[0].pos[axis]))
    planar += delta[0]**2 + delta[2]**2
    vertical += delta[1]**2
    heading += angle(frame.yaw_avatar-a.yaw_avatar-mix*angle(b.yaw_avatar-a.yaw_avatar))**2
    samples++
  }
  assert(samples > 0, 'No overlapping frame times')
  return { samples, planarRmsM: Math.sqrt(planar/samples), verticalRmsM: Math.sqrt(vertical/samples),
    headingRmsDeg: Math.sqrt(heading/samples) }
}

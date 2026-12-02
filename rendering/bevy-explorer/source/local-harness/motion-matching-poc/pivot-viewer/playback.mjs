const wrap = (t, duration) => ((t % duration) + duration) % duration
const lerp = (a, b, t) => a + (b - a) * t

export function rootAt(clip, time) {
  const values = clip.root
  const frame = Math.min(values.length - 1, Math.max(0, time * (clip.rate ?? 60)))
  const a = values[Math.floor(frame)]
  const b = values[Math.min(values.length - 1, Math.ceil(frame))]
  const alpha = frame - Math.floor(frame)
  return [lerp(a[1], b[1], alpha), lerp(a[2], b[2], alpha), lerp(a[3], b[3], alpha), lerp(a[4], b[4], alpha)]
}

function transform([x, y, z, yaw], [originX, originY, originZ, heading]) {
  const cos = Math.cos(heading), sin = Math.sin(heading)
  return [originX + x * cos + z * sin, originY + y, originZ + z * cos - x * sin, heading + yaw]
}

function runway(exit, entry, duration) {
  const gap = wrap(entry - exit + 1e-8, duration)
  return gap < .44 ? gap + duration : gap
}

function dclPass(source, clip, opposite, jogDuration) {
  const inTime = runway(opposite.exit, clip.entry, jogDuration) / 2
  const outTime = runway(clip.exit, opposite.entry, jogDuration) / 2
  const startDistance = inTime * source.speed
  const end = transform(rootAt(clip, clip.duration), [0, 0, startDistance, 0])
  return {
    duration: inTime + clip.duration + outTime, cue: inTime,
    sample(t) {
      if (t < inTime) return {
        clip: source.jog, time: wrap(clip.entry + t - inTime, jogDuration),
        root: [0, 0, t * source.speed, 0], label: 'Подбег',
      }
      if (t < inTime + clip.duration) {
        const time = t - inTime
        return { clip: clip.pose, time, root: transform(rootAt(clip, time), [0, 0, startDistance, 0]), label: 'Разворот' }
      }
      const time = t - inTime - clip.duration
      return { clip: source.jog, time: wrap(clip.exit + time, jogDuration), root: transform([0, 0, time * source.speed, 0], end), label: 'Выбег' }
    },
  }
}

function nativePass(clip) {
  const [x0, y0, z0, yaw0] = rootAt(clip, clip.start)
  const cos = Math.cos(yaw0), sin = Math.sin(yaw0)
  return {
    duration: clip.end - clip.start, cue: clip.cue,
    sample(t) {
      const time = clip.start + t
      const [x, y, z, yaw] = rootAt(clip, time)
      return {
        clip: clip.pose, time, root: [(x - x0) * cos - (z - z0) * sin, y - y0, (x - x0) * sin + (z - z0) * cos, yaw - yaw0],
        label: t < clip.cue ? 'Подбег' : t < clip.cue + (clip.focusDuration ?? .867) ? 'Разворот' : 'Выбег',
      }
    },
  }
}

export function makeCycle(source, direction, jogDuration, includeRunway = false) {
  const requested = direction === 'both' ? [1, -1] : direction === 'right' ? [1] : [-1]
  const available = requested.filter(side => source.clips.some(clip => clip.side === side))
  const sides = available.length ? available : [source.clips[0].side]
  const passes = []
  let origin = [0, 0, 0, -sides[0] * Math.PI / 2]
  let duration = 0
  let minX = 0, maxX = 0, minZ = 0, maxZ = 0
  for (const side of sides) {
    const clip = source.clips.find(clip => clip.side === side)
    const opposite = source.clips.find(clip => clip.side === -side)
    const pass = source.rig === 'dcl' && includeRunway && opposite && clip.entry !== undefined
      ? dclPass(source, clip, opposite, jogDuration)
      : nativePass({start: 0, end: clip.duration, cue: 0, focusDuration: clip.duration, ...clip,
        rate: clip.rate ?? source.rate ?? 60})
    const heading = origin
    const sample = t => {
      const result = pass.sample(t)
      return { ...result, root: transform(result.root, heading), side }
    }
    const samples = Math.ceil(pass.duration * 60)
    let length = 0
    let last = sample(0).root
    const first = last
    const path = new Float32Array((samples + 1) * 3)
    for (let i = 0; i <= samples; i++) {
      const current = sample(i / samples * pass.duration).root
      const [x, , z] = current
      path.set([x, .003, z], i * 3)
      minX = Math.min(minX, x)
      maxX = Math.max(maxX, x)
      minZ = Math.min(minZ, z)
      maxZ = Math.max(maxZ, z)
      length += Math.hypot(x - last[0], z - last[2])
      last = current
    }
    passes.push({ side, start: duration, duration: pass.duration, cue: duration + pass.cue, sample,
      clipName: clip.name, path, length, yaw: (last[3] - first[3]) * 180 / Math.PI })
    duration += pass.duration
    origin = sample(pass.duration).root
  }
  return {
    passes, duration,
    frame: { x: (minX + maxX) / 2, z: (minZ + maxZ) / 2, width: maxX - minX, depth: maxZ - minZ },
    sample(time) {
      const t = wrap(time, duration)
      const pass = passes.findLast(pass => pass.start <= t)
      return { ...pass.sample(t - pass.start), t, passTime: t - pass.start, pass }
    },
  }
}

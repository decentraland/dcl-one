// Extract original canvas frames and pair them with the nearest motion trace sample.
import { spawnSync } from 'node:child_process'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join, relative, resolve } from 'node:path'

const [before, after, reference, destination] = process.argv.slice(2).map(path => resolve(path))
if (!destination) throw Error('Pass before, after, Simple frames, and output directories')

function run(binary, args) {
  const command = spawnSync(binary, args, { encoding: 'utf8', windowsHide: true })
  if (command.status !== 0) throw Error(command.error?.message ?? command.stderr)
  return command.stdout
}

async function frames(dir, name, label) {
  const trace = (await readFile(join(dir, `${name}.jsonl`), 'utf8')).trim().split('\n').map(JSON.parse)
  const input = trace.find(row => row.type === 'frame' && row.in.right < 0)
  const clock = JSON.parse(await readFile(join(dir, `${name}.video.json`), 'utf8'))
  const offset = (Date.parse(trace[0].started_utc) - clock.startedAt) / 1000 + input.t
  const video = join(dir, `${name}.webm`)
  const times = run('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'frame=best_effort_timestamp_time', '-of', 'csv=p=0', video])
    .trim().split(/\r?\n/).map(time => Number.parseFloat(time) - offset)
  const selected = times.map((time, index) => ({ time, index })).filter(frame => frame.time >= -.09 && frame.time <= .60)
  if (!selected.length) throw Error(`${name} ${label} has no frames near reversal`)
  const output = join(destination, name, label)
  await mkdir(output, { recursive: true })
  const range = `between(n\\,${selected[0].index}\\,${selected.at(-1).index})`
  run('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-i', video, '-vf',
    `select=${range},setpts=N/TB,crop=iw*0.42:ih*0.65:iw*0.22:ih*0.24,scale=320:-2`, '-fps_mode', 'passthrough', join(output, '%03d.jpg')])
  const snapshots = JSON.parse(await readFile(join(dir, `${name}.pose.json`), 'utf8'))
  const result = selected.map(({ time }, index) => {
    const closest = snapshots.reduce((a, b) => Math.abs(a.t - time) < Math.abs(b.t - time) ? a : b)
    return { ms: Math.round(time * 1000), image: `${name}/${label}/${String(index + 1).padStart(3, '0')}.jpg`,
      clips: closest.clips, soleClearanceCm: closest.soleClearanceCm, traceMs: Math.round(closest.t * 1000) }
  })
  await writeFile(join(output, 'frames.json'), JSON.stringify(result, null, 2) + '\n')
  return result
}

function cell(frame) {
  if (!frame) return '<td></td>'
  const phase = frame.clips?.map(clip => `${clip.clip} ${clip.t.toFixed(2)} (${clip.w.toFixed(2)})`).join(' · ')
    ?? (frame.pose === undefined ? '' : `Database frame ${frame.pose}`)
  const feet = frame.soleClearanceCm
  return `<td><a href="${frame.image}"><img src="${frame.image}" loading="lazy"></a><div>${frame.ms} ms${feet ? ` · feet ${feet.Left} / ${feet.Right} cm` : ''}</div><small>${phase}</small></td>`
}

const panels = []
const referenceLog = await readFile(join(reference, '..', 'reference.log'))
const nativePoses = new Map(referenceLog.toString(referenceLog[0] === 255 ? 'utf16le' : 'utf8').split(/\r?\n/)
  .filter(line => line.startsWith('TRACE,')).map(line => {
    const fields = line.split(',')
    return [`${fields[1]}-${fields[2]}`, Number(fields.at(-1))]
  }))
for (const [name, heading, nativePhase] of [['side-walk', 'Walk', 2], ['side-jog', 'Jog', 5], ['side-sprint', 'Sprint', 8]]) {
  const [original, current] = await Promise.all([frames(before, name, 'before'), frames(after, name, 'after')])
  const rows = []
  for (let ms = -50; ms <= 550; ms += 33) {
    const closest = collection => collection.reduce((a, b) => Math.abs(a.ms - ms) < Math.abs(b.ms - ms) ? a : b)
    const tick = Math.max(1, Math.round(ms * .06) + 1)
    const path = join(reference, `reverse-${nativePhase}-${tick}.png`)
    const native = ms >= 0 ? { image: relative(destination, path).replaceAll('\\', '/'), ms: Math.round((tick - 1) * 1000 / 60),
      pose: nativePoses.get(`${nativePhase}-${tick}`) } : undefined
    rows.push(`<tr><th>${ms} ms</th>${cell(closest(original))}${cell(closest(current))}${cell(native)}</tr>`)
  }
  panels.push(`<section><h2>${heading}</h2><p>All captured frames and phases. <a href="${name}/before/frames.json">Before</a> · <a href="${name}/after/frames.json">After</a></p><table><thead><tr><th>From D→A</th><th>Bevy before</th><th>Bevy after</th><th>Simple Motion Matching</th></tr></thead><tbody>${rows.join('')}</tbody></table></section>`)
}

await writeFile(join(destination, 'index.html'), `<!doctype html><html lang="en"><meta charset="utf-8"><title>D → A turn</title><style>
body{font:16px system-ui,sans-serif;margin:24px;color:#1f2937;background:#f8fafc}table{border-collapse:collapse;width:100%}td,th{padding:6px;border:1px solid #cbd5e1;text-align:left;vertical-align:top}td{width:30%}img{display:block;width:100%;max-width:320px}small{color:#475569}section{margin-bottom:32px}
</style><h1>D → A turn</h1><p>Bevy frames are aligned approximately to the input by capture time. Foot height is estimated from the active clips. Simple Motion Matching has three trigger positions, including an intermediate gait.</p>${panels.join('')}</html>`)

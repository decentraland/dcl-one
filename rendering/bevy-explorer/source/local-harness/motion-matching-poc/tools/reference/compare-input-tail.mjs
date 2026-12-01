import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'

const [tracePath, inputPath] = process.argv.slice(2)
assert(tracePath && inputPath, 'Pass the Explorer movement trace and SDK input packet log')

const [traceText, inputText] = await Promise.all([tracePath, inputPath].map(path => readFile(path, 'utf8')))
const rows = traceText.trim().split(/\r?\n/).map(line => JSON.parse(line)).filter(row => row.type === 'frame')
assert(rows.length && rows.every(row => Number.isInteger(row.extra?.engine_frame) &&
  Number.isInteger(row.extra?.input_buttons) && Number.isFinite(row.extra?.input_camera_yaw)),
  'Expected the independent engine-frame input observations in the movement trace')
const expected = new Map(rows.map((row, index) => [row.extra.engine_frame, {
  index, dt:row.dt, buttons:row.extra.input_buttons, yaw:row.extra.input_camera_yaw,
}]))
assert.equal(expected.size, rows.length, 'Duplicate engine frame in movement trace')

const lines = inputText.trim().split(/\r?\n/)
const packetTexts = lines.filter(line => line.includes('[mm-gasp-input] '))
const parsePacket = line => JSON.parse(line.slice(line.indexOf('[mm-gasp-input] ') + '[mm-gasp-input] '.length))
const packets = packetTexts.length ? packetTexts.map(parsePacket) : JSON.parse(inputText)
assert(Array.isArray(packets) && packets.length, 'Expected one or more SDK input packets')
const delivered = new Map()
const duplicates = []
for (const packet of packets) {
  const samples = packet.samples ?? packet.frames
  assert(Array.isArray(samples), 'Expected the exact drained frame tuples in the SDK log')
  for (const [frame, dt, buttons, yaw] of samples) {
    assert(Number.isInteger(frame) && frame >= 0 && frame <= 0xffffffff && Number.isFinite(dt) &&
      Number.isInteger(buttons) && Number.isFinite(yaw), 'Invalid SDK-delivered frame')
    if (delivered.has(frame)) duplicates.push(frame)
    delivered.set(frame, {dt, buttons, yaw})
  }
}
const matching = []
const mismatches = []
const differences = {dt:0, cameraYaw:0}
for (const [frame, actual] of delivered) {
  const wanted = expected.get(frame)
  if (!wanted) continue
  matching.push(wanted.index)
  const dt = Math.abs(actual.dt - wanted.dt)
  const cameraYaw = Math.abs(((actual.yaw - wanted.yaw) % 360 + 540) % 360 - 180)
  differences.dt = Math.max(differences.dt, dt)
  differences.cameraYaw = Math.max(differences.cameraYaw, cameraYaw)
  if (actual.buttons !== wanted.buttons || dt > 1e-6 || cameraYaw > 5e-5) {
    mismatches.push({frame, actual, wanted, dt, cameraYaw})
  }
}
assert(matching.length, 'SDK and engine observed no common frames')
const start = Math.min(...matching), end = Math.max(...matching)
const missing = rows.slice(start,end+1)
  .map(row => row.extra.engine_frame)
  .filter(frame => !delivered.has(frame))
const tailGaps = packets.map(packet => packet.dropped ?? 0)
const dropped = Math.max(...tailGaps)
const enginePrefix = start
const engineSuffix = rows.length - end - 1
const outOfOrder = matching.filter((index, previous) => previous > 0 && matching[previous - 1] > index)
  .map(index => rows[index].extra.engine_frame)
const pass = !mismatches.length && !duplicates.length && !missing.length && !outOfOrder.length && dropped === 0 &&
  enginePrefix === 0 && engineSuffix === 0
console.log(JSON.stringify({pass, compared:matching.length, outsideTrace:delivered.size-matching.length,
  enginePrefix, engineSuffix, missing, duplicates, outOfOrder, dropped, mismatches, differences}))
if (!pass) process.exitCode = 1

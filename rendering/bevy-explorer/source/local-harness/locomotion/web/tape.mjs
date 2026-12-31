import { ACTION, alignment, difference, dot, equalTick, isAtCentre, isRest, orderMatches, planar } from './observations.mjs'

const POS = sample => sample.pose.value.position
const VEL = sample => sample.motion.value.actual
const FORWARD = 'IA_FORWARD'
const RIGHT = 'IA_RIGHT'
const JUMP = 'IA_JUMP'
const PASS = 'pass'
const FAIL = 'fail'
const UNKNOWN = 'inconclusive'

function sequenceStatus(events, expected) {
  if (orderMatches(events, expected)) return PASS
  const key = ([action, down]) => `${action}:${down}`
  const observed = events.map(({ action, down }) => key([action, down])).sort()
  const prescribed = expected.map(key).sort()
  // A read of the retained GO store can miss an edge. A fully observed permutation
  // of the expected edges is evidence of reordering.
  return JSON.stringify(observed) === JSON.stringify(prescribed) ? FAIL : UNKNOWN
}

function poseCoverage(poses, start, end, maximumGap) {
  const first = poses[0]
  const last = poses.at(-1)
  if (!first || !last) return { bracketed: false, maxGapUpperMs: null, samples: 0 }
  const gaps = poses.slice(1).map((sample, i) => sample.hi - poses[i].lo)
  const maxGapUpperMs = Math.max(first.hi - start, ...gaps)
  return { bracketed: first.hi - start <= maximumGap && last.lo >= end && maxGapUpperMs <= maximumGap,
    maxGapUpperMs, samples: poses.length }
}

export async function rebindForward(evaluate) {
  return await evaluate(`(async () => {
    if (!document.hasFocus() || !self.crossOriginIsolated || typeof window.__bridgeSession !== 'string')
      return { supported: false, reason: 'The stock HUD bindings bridge is unavailable' };
    const channel = new BroadcastChannel('bevy-ui-bridge#' + window.__bridgeSession);
    const request = (msg, accept) => new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(Error('Binding readback timed out: ' + msg.kind)), 3000);
      channel.onmessage = ({ data }) => {
        const bindings = data?.msg?.bindings;
        if (data?.to !== 'page' || data?.msg?.kind !== 'bindings' || !Array.isArray(bindings) || !accept(bindings)) return;
        clearTimeout(timer);
        resolve(bindings);
      };
      channel.postMessage({to: 'scene', msg});
    });
    const forward = rows => rows.find(([action]) => action.Scene === 'IaForward')?.[1];
    try {
      const initial = await request({kind: 'getBindings'}, () => true);
      if (!forward(initial)?.includes('KeyW') ||
          initial.some(([action, keys]) => action.Scene !== 'IaForward' && keys.includes('KeyG')))
        return { supported: false, reason: 'The fresh profile has no free G or no W forward binding' };
      const update = initial.map(([action, keys]) => [action, action.Scene === 'IaForward'
        ? keys.map(key => key === 'KeyW' ? 'KeyG' : key) : keys]);
      const changed = await request({kind: 'setBindings', bindings: update},
        rows => forward(rows)?.includes('KeyG') && !forward(rows)?.includes('KeyW'));
      return { supported: true, before: forward(initial), after: forward(changed) };
    } finally { channel.close(); }
  })()`)
}

export async function playTape(probe, { fps, realmOrigin }, evidence, checks, metrics) {
  const { wait, dispatch, state, world, readyWorld, requireFocus, command, makePointerWindow, readCapture } = probe
  const shortLimitMs = Math.min(30, 1000 / fps)

  function record(id, status, reason, observations) {
    checks.push({ id, status, reason, observations, evidence: 'input-evidence.json' })
  }
  async function rest(samples, timeoutMs = 3600, centre = false) {
    const end = performance.now() + timeoutMs
    let previous
    do {
      const current = await state()
      samples.push(current)
      const valid = isRest(current.motion.value) && (!centre || isAtCentre(POS(current)))
      if (valid && previous && current.pose.lo - previous.pose.hi >= 45 &&
          planar(difference(POS(current), POS(previous))) <= 0.02 &&
          Math.abs(POS(current)[1] - POS(previous)[1]) <= 0.02) return current
      previous = valid ? current : undefined
      await wait(60)
    } while (performance.now() < end)
    return null
  }
  async function runTrial(id, run) {
    const data = { id, startSamples: [], stopSamples: [], edgeStart: evidence.sends.length }
    evidence.trials.push(data)
    await readyWorld(realmOrigin)
    await requireFocus()
    data.teleport = await command('/teleport 24 44 --spawn track-centre')
    data.start = await rest(data.startSamples, 6500, true)
    if (!data.start) {
      record(id, UNKNOWN, 'No grounded and stationary start at track-centre')
      return null
    }
    const window = await makePointerWindow(data)
    await run({ data, window, press: (code, down) => dispatch(code, down, id) })
    data.edgeEnd = evidence.sends.length
    data.events = window.rows()
    data.stop = await rest(data.stopSamples)
    await readyWorld(realmOrigin)
    await requireFocus()
    const captured = await readCapture()
    data.dom = captured.dom.slice(data.edgeStart, data.edgeEnd)
    return data
  }
  async function heldDirection(code, label, expected = true) {
    const data = await runTrial(label, async ({ data, window, press }) => {
      await press(code, true)
      await window.watch(330)
      data.moving = await state()
      await press(code, false)
      await window.watch(380)
    })
    if (!data) return null
    const events = data.events.filter(row => row.action === ACTION[code])
    const displacement = difference(POS(data.moving), POS(data.start))
    const heldMs = data.dom[1]?.domMs - data.dom[0]?.domMs
    const ordered = sequenceStatus(events, [[ACTION[code], true], [ACTION[code], false]])
    const moving = planar(displacement) > 0.08 && planar(VEL(data.moving)) > 0.25 && dot(displacement, VEL(data.moving)) > 0
    const stayed = planar(displacement) < 0.02 && planar(VEL(data.moving)) < 0.1
    const result = !(heldMs >= 220 && heldMs <= 1250) ? UNKNOWN
      : expected ? (!moving || ordered === FAIL ? FAIL : ordered)
        : (!stayed || events.length ? FAIL : PASS)
    record(label, result, result === UNKNOWN ? 'Hold duration or retained SDK rows incomplete' : undefined,
      { heldMs, displacementM: displacement, speedMps: planar(VEL(data.moving)), ordered, stopped: !!data.stop })
    return data
  }
  const directions = {}
  for (const [direction, key] of Object.entries({ forward: 'KeyW', backward: 'KeyS', left: 'KeyA', right: 'KeyD' })) {
    const data = await heldDirection(key, 'held-' + direction)
    if (data) directions[direction] = difference(POS(data.moving), POS(data.start))
  }
  if (Object.keys(directions).length === 4 && Object.values(directions).every(vector => planar(vector) > 0.08)) {
    const { forward, backward, left, right } = directions
    const forwardBackward = alignment(forward, backward)
    const leftRight = alignment(left, right)
    const forwardLeft = alignment(forward, left)
    record('direction-axes', forwardBackward < -0.85 && leftRight < -0.85 && Math.abs(forwardLeft) < 0.30 ? PASS : FAIL,
      undefined, { forwardBackward, leftRight, forwardLeft })
  } else record('direction-axes', UNKNOWN, 'Four moving direction samples required')

  const chord = await runTrial('chord-partial-release', async ({ data, window, press }) => {
    await Promise.all([press('KeyW', true), press('KeyD', true)])
    await window.watch(330)
    data.diagonal = await state()
    await press('KeyD', false)
    await window.watch(250)
    data.straight = await state()
    await press('KeyW', false)
    await window.watch(380)
  })
  if (chord && directions.forward && directions.right) {
    const diag = VEL(chord.diagonal)
    const straight = VEL(chord.straight)
    const diagForward = alignment(diag, directions.forward)
    const diagRight = alignment(diag, directions.right)
    const straightForward = alignment(straight, directions.forward)
    const physical = diagForward > 0.35 && diagRight > 0.35 && planar(straight) > 0.25 && straightForward > 0.90
    const ordered = sequenceStatus(chord.events.filter(row => [FORWARD, RIGHT].includes(row.action)),
      [[FORWARD, true], [RIGHT, true], [RIGHT, false], [FORWARD, false]])
    const phaseDomMs = chord.dom.slice(1).map((event, i) => event.domMs - chord.dom[i].domMs)
    const valid = phaseDomMs.length === 3 && phaseDomMs[1] >= 220 && phaseDomMs[1] <= 1250 &&
      phaseDomMs[2] >= 160 && phaseDomMs[2] <= 1250 && planar(directions.forward) > 0.08 && planar(directions.right) > 0.08
    record('chord-partial-release', !valid ? UNKNOWN : physical ? ordered : FAIL,
      !valid ? 'Chord holds or direction references unavailable' : undefined,
      { phaseDomMs, diagForward, diagRight, straightForward, diagonalMps: planar(diag), forwardMps: planar(straight), ordered })
  } else if (chord) record('chord-partial-release', UNKNOWN, 'Direction references unavailable')

  async function pulses(code, count) {
    const outcomes = []
    for (let i = 1; i <= count; i++) {
      const id = (code === 'Space' ? 'short-jump-' : 'horizontal-tap-') + i
      const data = await runTrial(id, async ({ data, window, press }) => {
        await Promise.all([press(code, true), press(code, false)])
        data.poses = []
        const until = performance.now() + 1430
        await Promise.all([window.watch(720), (async () => {
          do {
            data.poses.push(await world())
            if (performance.now() < until) await wait(10)
          } while (performance.now() < until)
        })()])
      })
      if (!data) continue
      const events = data.events.filter(row => row.action === ACTION[code])
      const ord = sequenceStatus(events, [[ACTION[code], true], [ACTION[code], false]])
      const pressMs = data.dom[1]?.domMs - data.dom[0]?.domMs
      const short = pressMs >= 0 && pressMs <= shortLimitMs
      const sameTick = short && equalTick(events)
      const start = POS(data.start)
      const peakY = Math.max(0, ...data.poses.map(sample => sample.value.position[1] - start[1]))
      const planarM = Math.max(0, ...data.poses.map(sample => planar(difference(sample.value.position, start))))
      const coverage = poseCoverage(data.poses, data.dom[0]?.domMs, (data.dom[1]?.domMs ?? Infinity) + 850, 125)
      const qualified = sameTick && ord === PASS
      const physicalPass = peakY > 0.20
      const physicalStatus = physicalPass ? PASS : coverage.bracketed ? FAIL : UNKNOWN
      const status = !short ? UNKNOWN : ord === FAIL ? FAIL : !qualified ? UNKNOWN : physicalStatus
      outcomes.push({ id, status, pressMs, sameTick, qualified, ord, peakY, planarM, coverage, physicalPass })
    }
    return outcomes
  }
  const jump = await pulses('Space', 6)
  const qualifiedJump = jump.filter(row => row.qualified)
  const jumpStatus = jump.some(row => row.status === FAIL) ? FAIL
    : qualifiedJump.length && qualifiedJump.every(row => row.status === PASS) ? PASS : UNKNOWN
  metrics.shortJump = { planned: 6, trials: jump.length, sameTick: jump.filter(row => row.sameTick).length,
    qualified: qualifiedJump.length, adequatePoseCoverage: jump.filter(row => row.coverage.bracketed).length,
    physicalPass: jump.filter(row => row.physicalPass).length,
    qualifiedPhysicalPass: qualifiedJump.filter(row => row.physicalPass).length }
  record('short-jump', jumpStatus, jumpStatus === UNKNOWN ? 'No decisive short same-tick jump with adequate order and pose evidence' : undefined, jump)
  const heldJump = await runTrial('held-jump', async ({ data, window, press }) => {
    await press('Space', true)
    data.poses = []
    await Promise.all([window.watch(400), (async () => {
      const end = performance.now() + 400
      do {
        data.poses.push(await world())
        if (performance.now() < end) await wait(10)
      } while (performance.now() < end)
    })()])
    await press('Space', false)
    await window.watch(380)
  })
  if (heldJump) {
    const heldMs = heldJump.dom[1]?.domMs - heldJump.dom[0]?.domMs
    const jumpOrder = sequenceStatus(heldJump.events.filter(row => row.action === JUMP), [[JUMP, true], [JUMP, false]])
    const peakY = Math.max(0, ...heldJump.poses.map(sample => sample.value.position[1] - POS(heldJump.start)[1]))
    const coverage = poseCoverage(heldJump.poses, heldJump.dom[0]?.domMs, (heldJump.dom[0]?.domMs ?? Infinity) + 320, 125)
    const status = !(heldMs >= 300 && heldMs <= 1250) ? UNKNOWN : jumpOrder === FAIL ? FAIL
      : peakY > 0.20 ? jumpOrder : coverage.bracketed ? FAIL : UNKNOWN
    record('held-jump', status, undefined, { heldMs, ordered: jumpOrder, peakY, coverage })
  }
  const taps = await pulses('KeyW', 3)
  // Horizontal sub-tick movement is a separate hypothesis. Keep the actual pose and ordering descriptive.
  metrics.horizontalTap = { planned: 3, trials: taps.length, sameTick: taps.filter(row => row.sameTick).length,
    observedMoreThan1mm: taps.filter(row => row.planarM > 0.001).length, observations: taps }

  async function notches(code, label, count) {
    const outcomes = []
    for (let i = 1; i <= count; i++) {
      const id = label + '-' + i
      const data = await runTrial(id, async ({ data, window, press }) => {
        await press(code, true)
        await window.watch(330)
        data.moving = await state()
        data.notchWatermark = window.rows().at(-1)?.ordinal ?? -1
        await Promise.all([press(code, false), press(code, true)])
        data.resumed = []
        const end = performance.now() + 320
        await Promise.all([window.watch(320), (async () => {
          do {
            data.resumed.push(await state())
            if (performance.now() < end) await wait(12)
          } while (performance.now() < end)
        })()])
        await press(code, false)
        await window.watch(380)
      })
      if (!data) continue
      const events = data.events.filter(row => row.action === FORWARD && row.ordinal > data.notchWatermark)
      const initialDown = data.events.some(row => row.action === FORWARD && row.down && row.ordinal <= data.notchWatermark)
      // The final cleanup Up is the last edge of this trial. It can only be removed when
      // three writes are observed and its Up is the last observed or tick-distinct write.
      const orderedFinalUp = events.at(-1)
      const pair = events.length === 3 && orderedFinalUp?.down === false &&
        Number.isSafeInteger(orderedFinalUp.tick) && Number.isSafeInteger(events[0].tick) &&
        orderedFinalUp.tick > events[0].tick ? events.slice(0, 2) : []
      const ord = sequenceStatus(pair, [[FORWARD, false], [FORWARD, true]])
      const gapMs = data.dom[2]?.domMs - data.dom[1]?.domMs
      const sameTick = gapMs >= 0 && gapMs <= shortLimitMs && equalTick(pair)
      const speeds = data.resumed.filter(sample => sample.motion.lo >= data.dom[2]?.domMs &&
        sample.motion.hi < data.dom[3]?.domMs).map(sample => planar(VEL(sample)))
      const beforeMps = planar(VEL(data.moving))
      const minMps = speeds.length ? Math.min(...speeds) : null
      const enough = speeds.length >= 2 && beforeMps > 0.25
      const qualified = initialDown && sameTick && ord === PASS
      const status = initialDown && sameTick && ord === FAIL ? FAIL
        : !qualified || !enough ? UNKNOWN : minMps >= 0.85 * beforeMps ? PASS : FAIL
      outcomes.push({ id, status, gapMs, sameTick, qualified, ord, beforeMps, minMps, speedSamples: speeds.length })
    }
    const status = outcomes.some(row => row.status === FAIL) ? FAIL : outcomes.some(row => row.status === PASS) ? PASS : UNKNOWN
    record(label, status, status === UNKNOWN ? 'No decisive ordered same-tick notch with adequate motion evidence' : undefined, outcomes)
    return outcomes
  }
  const plainNotch = await notches('KeyW', 'release-repress', 4)
  let binding
  try { binding = await rebindForward(probe.evaluate) } catch (error) {
    binding = { supported: false, reason: error.message }
  }
  evidence.remap = binding
  let remappedNotch = []
  if (binding.supported) {
    await heldDirection('KeyW', 'remap-original-key-inactive', false)
    await heldDirection('KeyG', 'remap-forward', true)
    remappedNotch = await notches('KeyG', 'remap-release-repress', 3)
  }
  record('remap-readback', binding.supported ? PASS : UNKNOWN, binding.reason, binding)
  const allNotches = [...plainNotch, ...remappedNotch]
  metrics.releaseRepress = { planned: binding.supported ? 7 : 4, trials: allNotches.length,
    defaultTrials: plainNotch.length, remappedTrials: remappedNotch.length,
    sameTick: allNotches.filter(row => row.sameTick).length, qualified: allNotches.filter(row => row.qualified).length,
    qualifiedPass: allNotches.filter(row => row.status === PASS).length }
  const missingStop = []
  const stopsWithoutCoverage = []
  for (const data of evidence.trials.filter(row => row.start && !row.stop)) {
    const samples = data.stopSamples
    const adequatelyObserved = samples.length >= 3 && samples.at(-1).pose.lo - samples[0].pose.hi >= 2200
    const failures = adequatelyObserved ? missingStop : stopsWithoutCoverage
    failures.push(data.id)
  }
  const evaluatedStops = evidence.trials.filter(data => data.start).length
  record('stop-and-settle', missingStop.length ? FAIL : !evaluatedStops || stopsWithoutCoverage.length ? UNKNOWN : PASS,
    undefined, { evaluated: evaluatedStops - stopsWithoutCoverage.length, missed: missingStop, unobserved: stopsWithoutCoverage })
}

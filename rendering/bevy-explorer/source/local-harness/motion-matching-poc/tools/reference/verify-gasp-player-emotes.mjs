import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const [outputPath, driverDirectory, scene = 'http://localhost:8256', explorer = 'http://localhost:5187'] = process.argv.slice(2)
assert(outputPath && driverDirectory, 'Pass an evidence output path and the LOCOMOTION browser-driver directory')
const browserModule = name => import(pathToFileURL(resolve(driverDirectory, name)).href)
const [{launch}, {goToUrlDestination, sleep, waitFor}] = await Promise.all([browserModule('driver-ext.mjs'), browserModule('lib.mjs')])
const output = resolve(outputPath)
const about = await (await fetch(scene + '/about')).json()
const content = about.content?.publicUrl ?? scene + '/content'
const [entity] = await (await fetch(content + '/entities/active', { method: 'POST',
  headers: { 'content-type': 'application/json' }, body: JSON.stringify({ pointers: ['0,0'] }) })).json()
assert.equal(entity.metadata.display.title, 'Motion Matching References')
const assets = new Set(entity.content.map(file => file.file.toLowerCase()))
assert(assets.has('data/gasp-live-manifest.json-0.bin'))
const ordinal = 10 + Number(assets.has('data/itsashn-itsashn.json-0.bin'))
const url = new URL(explorer)
url.search = new URLSearchParams({baseDomain:'decentraland.zone', realm:'http://127.0.0.1:8135',
  position:'24,44', portables:scene, bridgePort:'8110', guest:'1'})
const engine = await (await fetch(url.origin + '/engine/pkg/build-info.json')).json()
const driver = await launch({ url: url.href, headless: false, windowSize: [1100, 740] })
const con = command => driver.console(command, {timeout: 20000})
const report = async () => JSON.parse(await con('/avatar_state --panel'))
const log = message => driver.consoleMessages().some(line => line.text.includes(message))
const wave = 'urn:decentraland:off-chain:base-emotes:wave'
const appearance = ({kind, selected, rendered}) => ({kind, selected, rendered})

async function click(xFromRight, yFromTop) {
  const point = await driver.appEval(`(() => {
    if (document.pointerLockElement) document.exitPointerLock()
    const canvas = [...document.querySelectorAll('canvas')].sort((a,b)=>b.width*b.height-a.width*a.height)[0]
    const r = canvas.getBoundingClientRect()
    const frame = window.frameElement?.getBoundingClientRect()
    const scale = Math.min(r.width/1920, r.height/1080)
    return { x: r.right+(frame?.left??0)-${xFromRight}*scale, y: r.top+(frame?.top??0)+${yFromTop}*scale }
  })()`)
  await driver.pageSend('Input.dispatchMouseEvent', {type:'mouseMoved', ...point})
  await sleep(240)
  await driver.pageSend('Input.dispatchMouseEvent', {type:'mousePressed', ...point, button:'left', buttons:1, clickCount:1})
  await sleep(250)
  await driver.pageSend('Input.dispatchMouseEvent', {type:'mouseReleased', ...point, button:'left', buttons:0, clickCount:1})
}

async function state(accept, what, timeout = 20000) {
  let latest
  await waitFor(async () => accept(latest = await report()), {what, timeout, interval: 75})
  return latest
}

const evidence = { engine: engine.wasmSha256, scene: entity.id }
function stash(key, profile) {
  const {kind, selected, rendered, movementPose, movementPoseReceived, emote, upperBodyEmote} = profile
  evidence[key] = {kind, selected, rendered, movementPose, movementPoseReceived, emote, upperBodyEmote}
}
async function screenshot(key) {
  await writeFile(resolve(output, 'player-' + key + '.jpg'), await driver.screenshot())
}
function matchWave(emote) {
  return emote?.urn === wave && emote?.source === 'triggeredEmote' && !emote.finished
}

try {
  await driver.ready({timeout: 90000})
  const arrival = new URL(url)
  arrival.searchParams.delete('position')
  await goToUrlDestination(driver, arrival.href, {timeout: 90000})
  assert.match(await con('/live_scenes'), /Motion Matching References/)
  await waitFor(() => log('[mm-references] ready: Simple Motion Matching'), {what:'Simple mode', timeout:90000})
  const baseline = await state(profile => profile.rendered?.processed, 'completed player profile')
  assert.equal(baseline.kind, 'player')
  assert.equal(baseline.selected.fromScene, false)
  assert(baseline.rendered.wearables.length > 0)
  assert.equal(baseline.movementPose, false)
  stash('beforeMode', baseline)
  const expanded = () => driver.consoleMessages().filter(m => m.text.includes('[mm-references] inspector ')).at(-1)?.text.includes('inspector expanded')
  for (let attempt = 0; attempt < 3 && !expanded(); attempt++) {
    await click(328,64)
    await sleep(600)
  }
  assert(expanded(), 'Could not expand the scene DEBUG panel')
  await click(415,154+36*ordinal)
  await waitFor(() => log('[mm-references] ready: Epic · Game Animation Sample 5.8 Mover · Live experiment'),
    {what:'GASP Mover selection', timeout:90000})
  await click(328,64)
  const live = await state(profile => profile.movementPose && profile.movementPoseReceived, 'streamed pose on the player')
  stash('live', live)
  assert.deepEqual(appearance(live), appearance(baseline))
  await screenshot('live')

  evidence.fullReply = await con('/emote ' + wave)
  const full = await state(profile => matchWave(profile.emote) && profile.movementPoseReceived && !profile.movementPose,
    'full-body wave supersedes the streamed pose')
  stash('fullBodyWave', full)
  assert.deepEqual(appearance(full), appearance(baseline))
  await screenshot('full-wave')
  const resumed = await state(profile => profile.movementPose && !matchWave(profile.emote),
    'GASP locomotion resumes after full-body wave')
  stash('afterFullBodyWave', resumed)
  assert.deepEqual(appearance(resumed), appearance(baseline))

  evidence.upperReply = await con('/emote --upper-body ' + wave)
  const upper = await state(profile => matchWave(profile.upperBodyEmote) && profile.movementPose && profile.movementPoseReceived,
    'upper-body wave overlays the streamed pose')
  stash('upperBodyWave', upper)
  assert.deepEqual(appearance(upper), appearance(baseline))
  await screenshot('upper-wave')
  const after = await state(profile => profile.movementPose && !matchWave(profile.upperBodyEmote),
    'GASP locomotion remains active after the upper-body wave')
  stash('afterUpperBodyWave', after)
  assert.deepEqual(appearance(after), appearance(baseline))
  console.log(JSON.stringify({gaspResumed:true, fullBodyWave:true, upperBodyWave:true, sameAppearance:true,
    body:after.rendered.bodyShape, wearables:after.rendered.wearables.length, equippedEmotes:after.selected.emotes.length}))
} finally {
  await writeFile(resolve(output, 'player-emote-verification.json'), JSON.stringify(evidence, null, 2))
  await driver.close()
}

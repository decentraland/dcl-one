import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const argv = process.argv.slice(2)
const headed = argv.includes('--headed')
const fixed = !headed
const only = argv.find(arg => arg.startsWith('--only='))?.slice(7)
const [checkout, output, scenarioId, ...ports] = argv.filter(arg => arg !== '--headed' && !arg.startsWith('--only='))
assert(checkout && output && /^[\w.-]+$/.test(scenarioId) && ports.length && ports.every(port => /^[a-z0-9-]+$/.test(port)),
  'Use <LOCOMOTION checkout> <output dir> <case ID> <modes in DEBUG order...> [--headed] [--only=<mode>]')
assert.equal(new Set(ports).size, ports.length, 'Duplicate controller requested')
assert(only === undefined || ports.includes(only), 'Selected controller is missing from DEBUG order')
const root = resolve(import.meta.dirname, '../..')
const scenario = JSON.parse(await readFile(resolve(root, '.local/ground-parity/cases', scenarioId + '.json'), 'utf8'))
assert.equal(scenario.id, scenarioId)
const out = resolve(output, headed ? 'headed' : 'headless')
await mkdir(out, { recursive: true })
const drive = resolve(checkout, '.agent-work/locomotion/bevy-drive')
const lib = await import(pathToFileURL(resolve(drive, 'lib.mjs')))
const { launch } = await import(pathToFileURL(resolve(drive, 'driver-ext.mjs')))
const host = process.env.MM_CONTROLLER_HOST ?? 'http://localhost:5184'
const scene = process.env.MM_CONTROLLER_PORTABLE ?? 'http://localhost:8231'
const build = await (await fetch(host + '/engine/pkg/build-info.json')).json()
const about = await (await fetch(scene + '/about')).json()
const content = about.content?.publicUrl ?? scene + '/content'
const [entity] = await (await fetch(content + '/entities/active', { method: 'POST',
  headers: { 'content-type': 'application/json' }, body: JSON.stringify({ pointers: ['0,0'] }) })).json()
assert.equal(entity.metadata.display.title, 'Ground Controller Lab')
const entry = entity.content.find(file => file.file === 'bin/game.js')
const files = entity.content.filter(({ file }) => file === entry.file || file.startsWith('data/'))
  .map(({ file, hash }) => [file, hash]).sort(([a], [b]) => a.localeCompare(b))
const served = Buffer.from(await (await fetch(content + '/contents/' + entry.hash)).arrayBuffer())
const bundle = createHash('sha256').update(served).update(JSON.stringify(files)).digest('hex')

const url = new URL(host)
url.search = new URLSearchParams({baseDomain:'decentraland.zone', realm:'http://127.0.0.1:8135',
  position:'24,44', portables:scene, bridgePort:'8110', guest:'1'})
const driver = await launch({ url: url.href, headless: !headed, windowSize: [1100, 740] })
const consoleCommand = command => driver.console(command, 40000)
async function tap(key) {
  const params = { key: key.toLowerCase(), code: 'Key' + key, windowsVirtualKeyCode: key.charCodeAt(0) }
  await driver.pageSend('Input.dispatchKeyEvent', { ...params, type: 'rawKeyDown' })
  await lib.sleep(180)
  await driver.pageSend('Input.dispatchKeyEvent', { ...params, type: 'keyUp' })
  await lib.sleep(120)
}

try {
  await driver.ready({ timeout: 90000 })
  const arrival = new URL(url)
  arrival.searchParams.delete('position')
  await lib.goToUrlDestination(driver, arrival.href, { timeout: 90000 })
  assert.match(await consoleCommand('/live_scenes'), /Ground Controller Lab/)
  for (const [index, port] of ports.entries()) {
    const since = index ? Date.now() : 0
    if (index) await tap('E')
    await lib.waitFor(() => driver.consoleMessages().some(line => line.at >= since &&
      /\[mm-ground-lab\] ready ([a-z0-9-]+)/.exec(line.text)?.[1] === port),
      { timeout: 90000, what: 'loaded ' + port })
    if (only && only !== port) continue
    await tap('F')
    const packets = new Map()
    const began = Date.now()
    function collect() {
      for (const { at, text } of driver.consoleMessages()) {
        if (at < began) continue
        const match = /\[mm-ground-lab-step\] (\[.*\])/.exec(text)
        if (match) packets.set(at + match[1], match[1])
      }
    }
    const timer = setInterval(collect, 220)
    const name = port + '-' + scenarioId
    try {
      const start = await consoleCommand('/movement_trace play --fps ' + scenario.fps + ' --dt ' + (fixed ? 'fixed' : 'real') +
        ' --start placed --spawn 64,0,64,' + scenario.camera_yaw + ' --repeat 1 --input keys ' + JSON.stringify(scenario))
      assert.deepEqual(JSON.parse(start).base, [20, 40])
      await lib.waitFor(async () => JSON.parse(await consoleCommand('/movement_trace status')).phase === 'done',
        { timeout: Math.ceil(40000 + scenario.duration * 2500), what: 'capsule replay ' + port })
      const rows = (await consoleCommand('/movement_trace fetch')).trim().split(/\r?\n/).map(JSON.parse)
      rows[0].extra.ground_capture = { headed, engine: build.wasmSha256, bundle }
      await writeFile(resolve(out, name + '.jsonl'), rows.map(row => JSON.stringify(row)).join('\n') + '\n')
      collect()
      const observed = [...packets.values()].map(row => JSON.parse(row))
      assert(observed.length, 'No controller step telemetry. Start the staged scene with MM_CONTROLLER_TRACE=1.')
      const worker = observed.map(([source, row]) => {
        assert.equal(source, port, 'Step trace came from the wrong controller')
        return row
      })
      await writeFile(resolve(out, name + '.ground.json'), JSON.stringify(worker))
      if (headed) await writeFile(resolve(out, name + '.jpg'), await driver.screenshot())
      console.log(JSON.stringify({ port, headed, frames: rows.length - 2, workerSteps: worker.at(-1)[1] }))
    } finally {
      clearInterval(timer)
    }
    if (only) break
  }
} catch (error) {
  const sceneLog = driver.consoleMessages().filter(line => line.text.includes('[mm-ground-lab]'))
  await writeFile(resolve(out, 'scene.log'), sceneLog.map(line => line.text).join('\n') + '\n')
  throw error
} finally {
  await driver.close()
}

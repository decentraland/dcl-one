// The synthetic input showcase: the `149,149-synthetic-input-showcase` scene of the
// `sdk7-test-scenes` repository, driven station by station through the console. Its driving
// script (`MCP_SHOWCASE.md` in the scene folder) names each station's steps, marks and expected
// log lines; the specs in this folder run those steps with the console commands this client has
// and leave a step that has no console line as a `todo` naming why.
//
// Two scenes, one spec: by default the client runs the deployed scene, at 149,149 of the
// `sdk7testscenes.dcl.eth` world on the target's backend (`DCL_E2E_BASE_DOMAIN`, zone by default;
// `DCL_E2E_SHOWCASE_REALM` names another world or realm). With `DCL_E2E_SHOWCASE_SCENE` set to the
// scene folder (absolute, built with `npm run build`), it serves that folder on a loopback realm
// instead (`driver/realm.ts`), as the drive tool does. Either way the client opens as a scene
// preview, which is what registers `/move_player_to` and `/debug_pointer`, and signs in a guest.
//
// The group runs only when named (`pnpm run e2e --showcase`): CI does not run it.
import assert from 'node:assert/strict'
import path from 'node:path'
import { after } from 'node:test'
import type { Explorer, PointerReport, SceneLogPage } from '../../driver/explorer.ts'
import { buildScene, serveRealm } from '../../driver/realm.ts'
import type { OpenOptions } from '../../driver/session.ts'
import { sleep, until } from '../../driver/wait.ts'

/** The scene's base parcel, and the world offset its local coordinates add. */
export const BASE_PARCEL = '149,149'
export const OFFSET = { x: 2384, y: 0, z: 2384 } as const
/** The world on the target's backend that holds the deployed scene at `BASE_PARCEL`. */
export const DEFAULT_SHOWCASE_REALM = 'sdk7testscenes.dcl.eth'

export type Vec3 = [number, number, number]

/** A scene-local point in Decentraland world coordinates, the axes every console command takes. */
export function world(x: number, y: number, z: number): Vec3 {
  return [x + OFFSET.x, y + OFFSET.y, z + OFFSET.z]
}

const localScene = process.env.DCL_E2E_SHOWCASE_SCENE?.trim() || undefined

/** Where the showcase runs, for the report: the folder served, or the realm. */
export let SHOWCASE_SOURCE: string
let realm: string
if (localScene) {
  const dir = path.resolve(localScene)
  const built = await buildScene(dir)
  // an ephemeral port: the Visual suite's realm takes the configured one in the same process
  const server = await serveRealm({ scenes: [built], port: 0, realmName: 'e2e-showcase' })
  after(() => server.close())
  realm = server.realm
  SHOWCASE_SOURCE = `the local scene ${dir} on ${server.realm}`
} else {
  realm = process.env.DCL_E2E_SHOWCASE_REALM?.trim() || DEFAULT_SHOWCASE_REALM
  SHOWCASE_SOURCE = `the deployed scene on ${realm}`
}

/** The one client every showcase scenario shares: a guest in scene preview at the base parcel. */
export const SHOWCASE_SESSION: OpenOptions = { realm, position: BASE_PARCEL, signIn: 'guest', preview: true }

/** A station's budget: a station walks between marks and waits for its scene's replies. */
export const STATION_TIMEOUT_MS = 300_000

// ---------------------------------------------------------------------------------------------
// The scene's log
// ---------------------------------------------------------------------------------------------

/** One `/scene_logs` line of the scene's own: `<seq> [<time>] [scene] <level> <text>`. */
export interface SceneLine {
  seq: number
  level: string
  text: string
}

const SCENE_LINE = /^(\d+) \[[^\]]*\] \[scene\] (\w+) (.*)$/

/** The scene's lines of a read; a client line and a message's further (indented) lines are left out. */
export function sceneLines(page: SceneLogPage): SceneLine[] {
  const lines: SceneLine[] = []
  for (const line of page.lines) {
    const match = SCENE_LINE.exec(line)
    if (match) lines.push({ seq: Number(match[1]), level: match[2]!, text: match[3]! })
  }
  return lines
}

/** The scene's log read from a cursor: `mark()` moves the cursor to now, and the reads and waits
 *  see only the lines logged after it. */
export class SceneLog {
  cursor = 0
  readonly explorer: Explorer

  constructor(explorer: Explorer) {
    this.explorer = explorer
  }

  /** Moves the cursor to the newest line, so later reads see only what follows. */
  async mark(): Promise<number> {
    const page = await this.explorer.sceneLogRead({ count: 1 })
    this.cursor = page.latestSeq
    return this.cursor
  }

  /** The scene's lines since the cursor. */
  async since(): Promise<SceneLine[]> {
    return sceneLines(await this.explorer.sceneLogRead({ since: this.cursor }))
  }

  /** The scene's lines since the cursor whose text matches. */
  async matching(pattern: RegExp): Promise<SceneLine[]> {
    return (await this.since()).filter((line) => pattern.test(line.text))
  }

  /** The first line since the cursor that matches, once the scene has logged it. */
  async waitFor(pattern: RegExp, timeoutMs = 10_000): Promise<SceneLine> {
    const lines = await until(
      () => this.matching(pattern),
      (found) => found.length > 0,
      { timeoutMs, intervalMs: 250, what: `a scene log line matching ${pattern}` }
    )
    return lines[0]!
  }

  /** At least `count` lines since the cursor that match, once the scene has logged them. */
  async waitForCount(pattern: RegExp, count: number, timeoutMs = 10_000): Promise<SceneLine[]> {
    return until(
      () => this.matching(pattern),
      (found) => found.length >= count,
      { timeoutMs, intervalMs: 250, what: `${count} scene log lines matching ${pattern}` }
    )
  }

  /** Fails when the scene logs a matching line within `settleMs` after the cursor. */
  async none(pattern: RegExp, settleMs = 1500): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, settleMs))
    const lines = await this.matching(pattern)
    assert.deepEqual(lines.map((line) => line.text), [], `no scene log line should match ${pattern}`)
  }
}

// ---------------------------------------------------------------------------------------------
// The scene's `[INIT]` map
// ---------------------------------------------------------------------------------------------

/** What the scene's `[INIT]` lines name: each interactable's purpose with its SDK entity id, and
 *  each floor mark and aim point with its world point. */
export interface InitMap {
  ids: Map<string, number>
  marks: Map<string, Vec3>
}

const INIT_ID = /^\[INIT\] (.+) => entityId (\d+)$/
const INIT_MARK = /^\[INIT\] MARK (.+) => local \([^)]*\) world \(([-\d.]+), ([-\d.]+), ([-\d.]+)\)$/

export function parseInit(lines: SceneLine[]): InitMap {
  const ids = new Map<string, number>()
  const marks = new Map<string, Vec3>()
  for (const { text } of lines) {
    const mark = INIT_MARK.exec(text)
    if (mark) {
      marks.set(mark[1]!, [Number(mark[2]), Number(mark[3]), Number(mark[4])])
      continue
    }
    const id = INIT_ID.exec(text)
    if (id) ids.set(id[1]!, Number(id[2]))
  }
  return { ids, marks }
}

let init: InitMap | undefined

/** The scene's `[INIT]` map, read once from the lines the client keeps. The ids hold across a
 *  reload. When the ring has dropped them (a long run), the scene is reloaded to log them again. */
export async function initMap(explorer: Explorer): Promise<InitMap> {
  if (init) return init
  let map = parseInit(sceneLines(await explorer.sceneLogRead({ since: 0 })))
  if (map.ids.size === 0) {
    const log = new SceneLog(explorer)
    await log.mark()
    await explorer.reload()
    await log.waitFor(/^\[INIT\] all stations ready/, 30_000)
    map = parseInit(await log.since())
  }
  assert.ok(map.ids.size > 0, 'the scene logged no [INIT] entity ids: is the showcase scene at the base parcel?')
  init = map
  return map
}

/** The SDK entity id the scene's `[INIT]` lines give a purpose. `purpose` is a substring or a
 *  pattern of the purpose text; it must name exactly one. */
export async function entityId(explorer: Explorer, purpose: string | RegExp): Promise<number> {
  const { ids } = await initMap(explorer)
  const found = [...ids].filter(([name]) => (typeof purpose === 'string' ? name.includes(purpose) : purpose.test(name)))
  assert.equal(found.length, 1, `exactly one [INIT] purpose should match ${purpose}; matched: ${found.map(([name]) => name).join(' | ') || 'none'}`)
  return found[0]![1]
}

/** The world point of a `[INIT] MARK` label (exact). */
export async function mark(explorer: Explorer, label: string): Promise<Vec3> {
  const point = (await initMap(explorer)).marks.get(label)
  assert.ok(point, `the scene logged no [INIT] MARK named "${label}"`)
  return point
}

// ---------------------------------------------------------------------------------------------
// Moving, aiming and reading
// ---------------------------------------------------------------------------------------------

/** Stands the player on a world point with the camera aimed at another, and waits until the player
 *  has landed and is still (`/move_player_to --camera-target --wait`). The script's approach marks
 *  are what keeps a ray clear of the other stations' colliders. */
export async function approach(explorer: Explorer, stand: Vec3, lookAt: Vec3): Promise<void> {
  const move = await explorer.moveTo(stand[0], stand[1], stand[2], { cameraTarget: lookAt })
  assert.equal(move.settled, true, `the move to (${stand.join(', ')}) should settle: ${move.warning ?? ''}`)
}

/** Asserts a pointer reply reached `entity` with nothing in the way. */
export function assertHit(reply: PointerReport, entity: number, what = `entity ${entity}`): void {
  assert.equal(reply.diagnosis, null, `${what}: the pointer command should reach it (diagnosis: ${reply.diagnosis})`)
  assert.equal(reply.hit?.container, entity, `${what}: the hit should be its collider, not entity ${reply.hit?.container}`)
}

/** A `TextShape`'s text: a readout board, read as the scene wrote it. */
export async function board(explorer: Explorer, entity: number): Promise<string> {
  const shape = await explorer.inspect<{ text?: string }>(entity, 'TextShape')
  assert.equal(typeof shape.text, 'string', `entity ${entity} should carry a TextShape with text`)
  return shape.text!
}

/** What `/debug_pointer` reports (preview): what the pointer targets now, without pressing. */
export interface PointerTarget {
  kind: 'scene_entity' | 'ui' | 'avatar' | 'nothing'
  container: number | null
  scene: string | null
  mesh: string | null
  inPlayerScene: boolean | null
  hitPoint: { x: number; y: number; z: number } | null
  playerDistance: number | null
  cameraDistance: number | null
  entries: PointerReport['entries']
  rayFromScreenCenter: boolean
  aimedByCommand: boolean
  ray: { origin: { x: number; y: number; z: number }; direction: { x: number; y: number; z: number } } | null
}

/** Reads the pointer target, keeping the debug overlay shown. */
export async function pointerTarget(explorer: Explorer): Promise<PointerTarget> {
  return JSON.parse(await explorer.run('/debug_pointer true')) as PointerTarget
}

/** The world RESET ALL STATIONS button: every counter, modifier, dot and panel back to its start. */
export async function resetStations(explorer: Explorer): Promise<void> {
  const log = new SceneLog(explorer)
  const button = await entityId(explorer, 'World RESET ALL STATIONS button')
  await explorer.setCameraMode('first_person')
  await approach(explorer, world(16, 0, 12), world(19, 1, 16))
  await log.mark()
  assertHit(await explorer.clickEntity(button), button, 'RESET ALL STATIONS')
  await log.waitFor(/^\[RESET\] reset #\d+ complete/)
}

/** Holds `keys` down in order for `ms`, then releases them in reverse; released whatever happens. */
export async function hold(explorer: Explorer, keys: string[], ms: number): Promise<void> {
  const held: string[] = []
  try {
    for (const key of keys) {
      await explorer.key(key, 'down')
      held.push(key)
    }
    await sleep(ms)
  } finally {
    for (const key of held.reverse()) await explorer.key(key, 'up')
  }
}

/** The board's text once it matches. */
export async function boardShows(explorer: Explorer, entity: number, pattern: RegExp, what: string): Promise<string> {
  return until(() => board(explorer, entity), (text) => pattern.test(text), { timeoutMs: 5000, intervalMs: 250, what })
}

/** A readout counter: the number after `<label>: `. */
export function counter(text: string, label: string): number {
  const found = new RegExp(`${label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}: (\\d+)`).exec(text)
  assert.ok(found, `the board should show "${label}": ${text}`)
  return Number(found[1])
}

// ---------------------------------------------------------------------------------------------
// Scene UI panels (S8, S9, S11)
// ---------------------------------------------------------------------------------------------

/** The status bar's line for a station's panel: `S8 panel: OPEN`, or `closed -- world button ...`. */
export function statusLine(texts: string[], station: string): string | undefined {
  const bar = texts.find((text) => text.startsWith('S8 panel: '))
  return bar?.split('\n').find((line) => line.startsWith(`${station} panel: `))
}

/** `PBPointerEvents` as `/inspect_component` reports it; `eventType` is `PET_UP` 0, `PET_DOWN` 1,
 *  `PET_HOVER_ENTER` 2, `PET_HOVER_LEAVE` 3. */
interface PointerEventsComponent {
  pointerEvents?: { eventType?: number }[]
}

const EVENT_NAMES = ['up', 'down', 'enter', 'leave']

/** The pointer events each scene UI element declares (`down+up`), one entry per element, sorted:
 *  what the script's `ui_list` reports as `pointerEventTypes`. A scene UI element is an entity with
 *  a `UiTransform`; React writes a `PointerEvents` for each handler it is given. */
export async function uiHandlers(explorer: Explorer): Promise<string[]> {
  const ui = new Set(await explorer.sceneEntities('UiTransform'))
  const handlers: string[] = []
  for (const id of await explorer.sceneEntities('PointerEvents')) {
    if (!ui.has(id)) continue
    const component = await explorer.inspect<PointerEventsComponent>(id, 'PointerEvents')
    const types = new Set((component.pointerEvents ?? []).map((entry) => EVENT_NAMES[entry.eventType ?? 0] ?? `type ${entry.eventType}`))
    handlers.push([...types].sort().join('+'))
  }
  return handlers.sort()
}

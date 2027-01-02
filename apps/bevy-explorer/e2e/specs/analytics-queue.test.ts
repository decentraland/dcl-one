// Analytics events a run could not deliver are kept on disk and sent by the next run, once.
//
// | Scenario                                                       | Client                               | Needs                              |
// | web: undelivered events are sent once by the next browser      | three Chromes on one kept profile    | web transport; `openssl`           |
// | desktop: undelivered events are sent once after a kill         | three clients on one profile folder  | `DCL_E2E_ANALYTICS_NATIVE_BIN`     |
// | desktop: a quit soon after launch keeps its events             | one client on a fresh profile folder | `DCL_E2E_ANALYTICS_NATIVE_BIN`     |
//
// A loopback server (`driver/segment-stub.ts`) stands in for Segment and nothing reaches the real
// host. On the web Chrome resolves the Segment host to the stub, whose certificate that Chrome alone
// trusts, so the build under test is unchanged. The desktop client's Segment host is a constant with
// no launch option (`SEGMENT_HOST`, `crates/analytics/src/segment_system.rs`): its scenarios need a
// build where that constant is `http://127.0.0.1:<DCL_E2E_SEGMENT_PORT>`, and refuse any other
// before starting it.
//
// Run 1 is refused (the web: 503; the desktop: nothing listens) and leaves its events on disk, read
// from there by message ID. Run 2 is accepted: each of those IDs arrives in exactly one batch
// answered 200 and leaves the disk. Run 3 sends events of its own and none of those.
//
// The scenarios restart their client, which the shared session does not, so they are plain tests
// that boot their own. Each signs in a fresh account, which deploys a profile on the target's
// catalyst.
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash, X509Certificate } from 'node:crypto'
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import { Explorer, messageIds, readTarget, ScenarioReport, serveSegmentStub, serveWebApp, signIn, spawnNative, until, WebConsole, type SegmentStub, type Target } from '../driver/index.ts'
import { chromeArgs } from '../driver/chrome.ts'
import { failureEvidence } from '../driver/harness.ts'

const SPEC = 'analytics-queue'
const SEGMENT_HOST = 'api.e.decentraland.org'
const NATIVE_BIN = process.env.DCL_E2E_ANALYTICS_NATIVE_BIN || undefined
const SEGMENT_PORT = Number(process.env.DCL_E2E_SEGMENT_PORT || 18746)
/** Longer than the queue's longest back-off between sends (60 s). */
const RESEND_TIMEOUT_MS = 90_000
/** Several of the engine's 10 s hand-overs to the queue. */
const QUEUE_TIMEOUT_MS = 60_000
/** Three boots, each with its sign-in or its sends. */
const TEST_TIMEOUT_MS = 25 * 60_000

const target = readTarget()

/** What these scenarios read of `/debug_analytics`; `batches` is null while a send holds the queue. */
interface AnalyticsState {
  consent: boolean
  storage: string
  batches: number | null
}

const analytics = (explorer: Explorer): Promise<AnalyticsState> => explorer.json<AnalyticsState>('/debug_analytics')

const waitForQueuedBatch = (explorer: Explorer): Promise<AnalyticsState> =>
  until(() => analytics(explorer), (state) => state.storage === 'disk' && (state.batches ?? 0) >= 1, {
    timeoutMs: QUEUE_TIMEOUT_MS,
    what: 'a batch in the queue on disk'
  })

/** The queue has sent all it held: an event an earlier run left would have gone out by now. */
const waitForDrainedQueue = (explorer: Explorer): Promise<AnalyticsState> =>
  until(() => analytics(explorer), (state) => state.storage === 'disk' && state.batches === 0, {
    timeoutMs: RESEND_TIMEOUT_MS,
    what: 'the queue on disk to drain'
  })

async function waitForResend(stub: SegmentStub, saved: string[]): Promise<void> {
  await until(() => saved.filter((id) => stub.accepted(id) === 0).length, (missing) => missing === 0, {
    timeoutMs: RESEND_TIMEOUT_MS,
    what: `the ${saved.length} saved events to be accepted (the value is how many are missing)`
  })
}

/** Run 3 has delivered events of its own and emptied its queue. */
async function waitForOwnEvents(stub: SegmentStub, explorer: Explorer): Promise<void> {
  await until(() => stub.ids(3, 200).size, (count) => count > 0, { timeoutMs: RESEND_TIMEOUT_MS, what: "the third run's own events" })
  await waitForDrainedQueue(explorer)
}

function assertAcceptedOnce(stub: SegmentStub, saved: string[]): void {
  const wrong = saved.map((id) => [id, stub.accepted(id)]).filter(([, count]) => count !== 1)
  assert.deepEqual(wrong, [], 'each saved event is accepted exactly once')
}

const stillThere = (saved: string[], ids: Iterable<string>): string[] => {
  const present = new Set(ids)
  return saved.filter((id) => present.has(id))
}

function temporaryFolder(t: TestContext, name: string): string {
  const folder = mkdtempSync(path.join(tmpdir(), `dcl-e2e-${name}-`))
  t.after(() => rmSync(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }))
  return folder
}

/** The report of one test: the console commands of all its clients, the batches the stub got and
 *  the counts; a failed step adds its client's page. */
function openReport(t: TestContext, name: string): { report: ScenarioReport; counts: Record<string, unknown>; files: Record<string, Uint8Array | string> } {
  const report = new ScenarioReport(SPEC, name)
  const counts: Record<string, unknown> = {}
  const files: Record<string, Uint8Array | string> = {}
  report.attach('counts.json', () => `${JSON.stringify(counts, null, 2)}\n`)
  t.after(async () => {
    await report.write(files)
    t.diagnostic(`${JSON.stringify(counts)}; report in ${report.dir}`)
  })
  return { report, counts, files }
}

function attachRequests(report: ScenarioReport, stub: SegmentStub): void {
  report.attach('segment-requests.jsonl', () => stub.requests.map((request) => `${JSON.stringify(request)}\n`).join(''))
}

// --- web ------------------------------------------------------------------------------------------

/** A certificate for the Segment host and Chrome's name for its key. */
function segmentCertificate(folder: string): { key: Buffer; cert: Buffer; spki: string } {
  const key = path.join(folder, 'key.pem')
  const cert = path.join(folder, 'cert.pem')
  const subject = ['-subj', `/CN=${SEGMENT_HOST}`, '-addext', `subjectAltName=DNS:${SEGMENT_HOST}`]
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', ...subject, '-keyout', key, '-out', cert], { stdio: 'ignore' })
  const pem = readFileSync(cert)
  const publicKey = new X509Certificate(pem).publicKey.export({ type: 'spki', format: 'der' })
  return { key: readFileSync(key), cert: pem, spki: createHash('sha256').update(publicKey).digest('base64') }
}

/** The files of the origin private file systems in a Chrome profile. */
function opfsFiles(profile: string): Buffer[] {
  const folder = path.join(profile, 'Default', 'File System')
  if (!existsSync(folder)) return []
  return readdirSync(folder, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => readFileSync(path.join(entry.parentPath, entry.name)))
}

/** The event IDs in the newest whole slot of the web queue
 *  (`dcl-state <sequence> <length>\n<JSON list of batches>`). */
function savedInOpfs(profile: string): string[] {
  let newest = { sequence: -1, ids: [] as string[] }
  for (const bytes of opfsFiles(profile)) {
    const header = /^dcl-state (\d+) (\d+)\n/.exec(bytes.subarray(0, 64).toString('latin1'))
    if (!header) continue
    const contents = bytes.subarray(header[0].length)
    const sequence = Number(header[1])
    if (contents.length !== Number(header[2]) || sequence <= newest.sequence) continue
    const batches: unknown = JSON.parse(contents.toString('utf8'))
    // the engine frames other state the same way
    if (Array.isArray(batches)) newest = { sequence, ids: messageIds(batches) }
  }
  return newest.ids
}

const termsSaved = (profile: string): boolean => opfsFiles(profile).some((bytes) => bytes.includes('"accepted_terms":1'))

/** Wait until the accepted terms are in the engine's saved config, without which the next run holds
 *  its queue closed. Two saves of the web client at once can lose the sign-in's; writing a setting
 *  back at its current value saves the config again. */
async function waitForSavedTerms(explorer: Explorer, profile: string): Promise<boolean> {
  const saved = (timeoutMs: number): Promise<boolean> => until(() => termsSaved(profile), Boolean, { timeoutMs, what: 'the accepted terms to be saved' })
  try {
    await saved(10_000)
    return true
  } catch {
    const settings = await explorer.json<Record<string, unknown>>('/debug_settings Audio')
    const [index, value] = Object.entries(settings).find(([key]) => /^\d+$/.test(key)) ?? []
    assert.ok(index !== undefined, 'an Audio setting to write back')
    await explorer.run(`/debug_settings Audio ${index} ${value}`)
    await saved(20_000)
    return false
  }
}

const noOpenssl = spawnSync('openssl', ['version']).status === 0 ? false : "no openssl on the PATH to make the Segment host's certificate"
const noWeb = target.transport === 'web' ? noOpenssl : "the standalone: its Segment host is the build's"

test('web: undelivered events are sent once by the next browser', { skip: noWeb, timeout: TEST_TIMEOUT_MS }, async (t) => {
  const { report, counts, files } = openReport(t, 'web')
  const folder = temporaryFolder(t, 'analytics-web')
  const profile = path.join(folder, 'chrome')
  const { spki, ...tls } = segmentCertificate(folder)
  const stub = await serveSegmentStub(0, tls)
  t.after(() => stub.close())
  attachRequests(report, stub)
  // one server for the three browsers: the queue belongs to the page's origin
  const app = target.webUrl ? undefined : await serveWebApp(target.webApp, 0)
  t.after(() => app?.close())
  const url = new URL(target.webUrl ?? app!.url)
  url.searchParams.set('baseDomain', target.baseDomain)

  async function browser<T>(run: number, status: number, steps: (explorer: Explorer) => Promise<T>): Promise<T> {
    stub.run = run
    stub.status = status
    const web = await WebConsole.launch({
      url: url.href,
      chrome: target.chrome,
      headless: !target.headed,
      args: [...chromeArgs(), `--host-resolver-rules=MAP ${SEGMENT_HOST}:443 127.0.0.1:${stub.port}`, `--ignore-certificate-errors-spki-list=${spki}`],
      windowSize: target.windowSize,
      profile
    })
    const explorer = new Explorer(web)
    explorer.onCommand((record) => report.record(record))
    try {
      return await steps(explorer)
    } catch (error) {
      for (const [name, content] of Object.entries(await failureEvidence(web).catch(() => ({})))) files[`run${run}-${name}`] = content
      throw error
    } finally {
      await explorer.close()
    }
  }

  await browser(1, 503, async (explorer) => {
    await signIn(explorer, target, 'guest')
    counts.termsSavedBySignIn = await waitForSavedTerms(explorer, profile)
    await waitForQueuedBatch(explorer)
    await until(() => stillThere(savedInOpfs(profile), stub.ids(1, 503)).length, (count) => count > 0, {
      timeoutMs: QUEUE_TIMEOUT_MS,
      what: 'a refused event to be saved'
    })
  })
  const saved = savedInOpfs(profile)
  Object.assign(counts, { refused: stub.ids(1, 503).size, saved: saved.length })
  assert.ok(saved.length > 0, 'run 1 left events on disk')
  assert.equal(stub.ids(1, 200).size, 0, 'run 1 delivered nothing')

  await browser(2, 200, async (explorer) => {
    try {
      await waitForResend(stub, saved)
    } finally {
      counts.resent = saved.filter((id) => stub.accepted(id) > 0).length
    }
    await waitForDrainedQueue(explorer)
    await until(() => stillThere(saved, savedInOpfs(profile)), (left) => left.length === 0, { timeoutMs: QUEUE_TIMEOUT_MS, what: 'the resent events to leave the disk' })
  })
  counts.acceptedInRun2 = stub.ids(2, 200).size
  assertAcceptedOnce(stub, saved)

  await browser(3, 200, (explorer) => waitForOwnEvents(stub, explorer))
  Object.assign(counts, { acceptedInRun3: stub.ids(3, 200).size, resentInRun3: stillThere(saved, stub.ids(3)).length })
  assert.deepEqual(stillThere(saved, stub.ids(3)), [], 'run 3 sends none of them')
  assertAcceptedOnce(stub, saved)
  assert.deepEqual(stub.unexpected, [], 'every request to the Segment host was a readable batch')
})

// --- desktop --------------------------------------------------------------------------------------

const QUEUE_FILE = 'analytics-queue.sqlite3'
const nativeTarget: Target = { ...target, transport: 'native' }
const noNative = NATIVE_BIN ? false : 'set DCL_E2E_ANALYTICS_NATIVE_BIN to a build whose SEGMENT_HOST is the loopback stub'

/** Any other build would send this run's events to the real host. */
function assertSendsToStub(bin: string): void {
  const bytes = readFileSync(bin)
  assert.ok(bytes.includes(`http://127.0.0.1:${SEGMENT_PORT}`), `${bin} does not send to http://127.0.0.1:${SEGMENT_PORT}`)
  assert.ok(!bytes.includes(`https://${SEGMENT_HOST}`), `${bin} names https://${SEGMENT_HOST}`)
}

/** A profile folder whose player has accepted the terms. */
function desktopProfile(t: TestContext): string {
  const profile = temporaryFolder(t, 'analytics-desktop')
  writeFileSync(path.join(profile, 'config.json'), JSON.stringify({ accepted_terms: 1 }))
  return profile
}

async function desktop(t: TestContext, profile: string, report: ScenarioReport): Promise<{ explorer: Explorer; exited: (signal?: NodeJS.Signals) => Promise<void> }> {
  const client = await spawnNative({
    bin: NATIVE_BIN!,
    args: ['--base-domain', target.baseDomain, '--realm', target.realm, '--position', target.position, ...target.native.args],
    env: { DCL_PROFILE_DIR: profile },
    startTimeoutMs: 180_000
  })
  t.after(() => client.close())
  const explorer = new Explorer(client)
  explorer.onCommand((record) => report.record(record))
  return { explorer, exited: (signal) => client.exited(signal) }
}

/** The event IDs in the queue file, read from a copy so that what a killed client left in its
 *  journal is applied there. */
function savedInSqlite(profile: string): string[] {
  const copy = mkdtempSync(path.join(tmpdir(), 'dcl-e2e-queue-'))
  try {
    for (const name of readdirSync(profile)) if (name.startsWith(QUEUE_FILE)) cpSync(path.join(profile, name), path.join(copy, name))
    const database = new DatabaseSync(path.join(copy, QUEUE_FILE))
    const rows = database.prepare('select message from analytics_events').all() as { message: string }[]
    database.close()
    return rows.flatMap((row) => messageIds(JSON.parse(row.message)))
  } finally {
    rmSync(copy, { recursive: true, force: true })
  }
}

test('desktop: undelivered events are sent once after a kill', { skip: noNative, timeout: TEST_TIMEOUT_MS }, async (t) => {
  assertSendsToStub(NATIVE_BIN!)
  const { report, counts } = openReport(t, 'desktop')
  const profile = desktopProfile(t)

  // nothing listens on the stub's port yet
  const first = await desktop(t, profile, report)
  await signIn(first.explorer, nativeTarget, 'fresh')
  await waitForQueuedBatch(first.explorer)
  if (process.platform !== 'win32') assert.equal(statSync(path.join(profile, QUEUE_FILE)).mode & 0o777, 0o600, 'only its owner can read the queue file')
  await first.exited('SIGKILL')
  const saved = savedInSqlite(profile)
  counts.saved = saved.length
  assert.ok(saved.length > 0, 'run 1 left events on disk')

  const stub = await serveSegmentStub(SEGMENT_PORT)
  t.after(() => stub.close())
  attachRequests(report, stub)
  stub.run = 2
  const second = await desktop(t, profile, report)
  try {
    await waitForResend(stub, saved)
  } finally {
    counts.resent = saved.filter((id) => stub.accepted(id) > 0).length
  }
  await waitForDrainedQueue(second.explorer)
  await second.exited('SIGKILL')
  counts.acceptedInRun2 = stub.ids(2, 200).size
  assertAcceptedOnce(stub, saved)
  assert.deepEqual(stillThere(saved, savedInSqlite(profile)), [], 'the resent events left the disk')

  stub.run = 3
  const third = await desktop(t, profile, report)
  await waitForOwnEvents(stub, third.explorer)
  await third.exited('SIGKILL')
  Object.assign(counts, { acceptedInRun3: stub.ids(3, 200).size, resentInRun3: stillThere(saved, stub.ids(3)).length })
  assert.deepEqual(stillThere(saved, stub.ids(3)), [], 'run 3 sends none of them')
  assertAcceptedOnce(stub, saved)
  assert.deepEqual(stub.unexpected, [], 'every request to the Segment host was a readable batch')
})

test('desktop: a quit soon after launch keeps its events', { skip: noNative, timeout: 10 * 60_000 }, async (t) => {
  assertSendsToStub(NATIVE_BIN!)
  const { report, counts } = openReport(t, 'desktop-early-quit')
  const profile = desktopProfile(t)
  const client = await desktop(t, profile, report)
  // the exit can come before the command's reply
  await Promise.race([client.explorer.run('/exit').catch(() => {}), client.exited()])
  await client.exited()
  const saved = savedInSqlite(profile)
  counts.saved = saved.length
  assert.ok(saved.length > 0, 'the quit left the held events on disk')
})

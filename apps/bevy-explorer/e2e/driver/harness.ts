// `scenario`: one end-to-end test. It shares the process's client, starts with every panel closed
// (Escape, as explorer-automation's SetUp does, until the HUD is at rest), records every console
// command and keeps the final frame, whatever the outcome, and a failed one's page as it looked.
// A scenario the client cannot run is a `todo` with its reason: the report lists it, and it is
// never a pass.
import { after, test, type TestContext } from 'node:test'
import path from 'node:path'
import { failureEvidence, withinBudget } from './evidence.ts'
import type { Explorer } from './explorer.ts'
import { ScenarioReport } from './report.ts'
import { closeGatekeeperStubs } from './gatekeeper-stub.ts'
import { closeToRest } from './rest.ts'
import { BOOT_ALLOWANCE_MS, closeSession, closeSessions, openExplorer, type OpenOptions } from './session.ts'

// Every spec imports this module before its first test, so this hook is the root's: it runs once
// every spec file is done (`--test-isolation=none` keeps them in one process) and closes the
// clients and the web server. Registered from inside a scenario it would be that scenario's, and
// the shared client would close after the first scenario.
after(async () => {
  await closeSessions()
  await closeGatekeeperStubs()
})

export interface ScenarioContext {
  explorer: Explorer
  t: TestContext
  report: ScenarioReport
  /** Register how to put back account state the scenario changes (the account is shared with
   *  every later scenario and run). The undos run after the body, whatever its outcome, once the
   *  final frame is kept, last registered first; register one before the change it undoes. */
  restore(undo: () => Promise<void>): void
}

export interface ScenarioOptions {
  /** The reason the client cannot run this scenario yet; the body does not run. */
  todo?: string
  /** A reason to skip; prefer `todo`, which the report counts apart. */
  skip?: string
  /** The body's budget, and each undo's; the first scenario's boot has its own (`BOOT_ALLOWANCE_MS`). */
  timeoutMs?: number
  /** Which client: the default session unless given. */
  session?: OpenOptions
  /** Keep the HUD as the scenario left it (no Escape first). */
  noEscape?: boolean
  /** Close the scenario's session once it is done: a session no later scenario uses would keep
   *  rendering beside the others, on the same GPU, until the run ends. */
  closeSession?: boolean
}

export const DEFAULT_SCENARIO_TIMEOUT_MS = 180_000

/** The spec file's name for the report, from its `import.meta.url`. */
export function specName(importMetaUrl: string): string {
  return path.basename(new URL(importMetaUrl).pathname).replace(/\.test\.ts$/, '')
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export function scenario(file: string, name: string, body: (ctx: ScenarioContext) => Promise<void>, options: ScenarioOptions = {}): void {
  if (options.todo) {
    test(name, { todo: options.todo }, () => {})
    return
  }
  if (options.skip) {
    test(name, { skip: options.skip }, () => {})
    return
  }
  const timeoutMs = options.timeoutMs ?? DEFAULT_SCENARIO_TIMEOUT_MS
  // The first scenario of a session boots the client, whose waits bound it; the scenario's own
  // budget starts once it is up. Node's timeout is the sum, and the undos' backstop.
  test(name, { timeout: BOOT_ALLOWANCE_MS + 2 * timeoutMs }, async (t) => {
    const explorer = await openExplorer(options.session)
    const report = new ScenarioReport(file, name)
    const stop = explorer.onCommand((record) => report.record(record))
    const files: Record<string, Uint8Array | string> = {}
    const undos: (() => Promise<void>)[] = []
    const failures: unknown[] = []
    try {
      if (!options.noEscape) await closeToRest(explorer)
      await withinBudget(body({ explorer, t, report, restore: (undo) => undos.push(undo) }), timeoutMs, `the scenario "${name}" to finish`)
    } catch (error) {
      failures.push(error)
    }
    try {
      files['final.png'] = await explorer.screenshot()
    } catch (error) {
      files['final.txt'] = `no final screenshot: ${message(error)}`
    }
    if (failures.length > 0) {
      try {
        Object.assign(files, await failureEvidence(explorer.console))
      } catch (error) {
        files['page.txt'] = `no page evidence: ${message(error)}`
      }
    }
    const bodyFailures = failures.length
    for (const undo of undos.reverse()) {
      try {
        await withinBudget(undo(), timeoutMs, `the restore after "${name}" to finish`)
      } catch (error) {
        failures.push(error)
      }
    }
    if (failures.length > bodyFailures) {
      // the page as the failed restore left it, beside the body's own
      try {
        for (const [file, content] of Object.entries(await failureEvidence(explorer.console))) files[`restore-${file}`] = content
      } catch (error) {
        files['restore-page.txt'] = `no page evidence: ${message(error)}`
      }
    }
    stop()
    await report.write(files)
    t.diagnostic(`${report.commandCount} console commands; report in ${report.dir}`)
    if (options.closeSession) await closeSession(options.session)
    if (failures.length === 1) throw failures[0]
    if (failures.length > 1) throw new AggregateError(failures, failures.map(message).join('; and the restore failed: '))
  })
}

/** A `scenario` bound to one spec file. */
export function spec(importMetaUrl: string): (name: string, body: (ctx: ScenarioContext) => Promise<void>, options?: ScenarioOptions) => void {
  const file = specName(importMetaUrl)
  return (name, body, options) => scenario(file, name, body, options)
}

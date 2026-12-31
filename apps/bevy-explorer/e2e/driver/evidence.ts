// What a failed run keeps of the page, and a bound for work that may never end.
import { type Console, scrubCredentials } from './console.ts'
import { TimeoutError } from './wait.ts'

/** How many of the page's last console lines a failed scenario keeps. */
export const CONSOLE_TAIL_LINES = 200
/** How long the page's screenshot may take: a page that stopped answering must not hold the run. */
export const EVIDENCE_TIMEOUT_MS = 30_000

/** What a failed scenario keeps beside its command log and the engine's frame, where the transport
 *  can tell: the page as it looks, the HUD included (`page.jpg`: on the web the engine's frame has
 *  no HUD), and the page's last console lines (`console.txt`). */
export async function failureEvidence(console_: Console, timeoutMs = EVIDENCE_TIMEOUT_MS): Promise<Record<string, Uint8Array | string>> {
  if (!console_.evidence) return {}
  const evidence = await withinBudget(console_.evidence(), timeoutMs, "the page's screenshot and console")
  // the report is a public artifact: a line can carry a credential (a room's access token)
  const lines = evidence.console.slice(-CONSOLE_TAIL_LINES).map(scrubCredentials)
  const files: Record<string, Uint8Array | string> = { 'console.txt': `${lines.join('\n')}\n` }
  if (evidence.screenshot) files['page.jpg'] = evidence.screenshot
  return files
}

/** `work`, or a `TimeoutError` once `timeoutMs` have passed. The work is not cancelled: a
 *  scenario's final frame is taken while its body may still be running. */
export function withinBudget<T>(work: Promise<T>, timeoutMs: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new TimeoutError(what, timeoutMs, undefined)), timeoutMs)
  })
  return Promise.race([work, deadline]).finally(() => clearTimeout(timer))
}

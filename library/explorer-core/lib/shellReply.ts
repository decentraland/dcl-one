// How the shell answers the app's requests: `bevy-shell:request` in, one `bevy-shell:response` out. A failure crosses as a message (for people) and a code (for the app, which matches the code, never the message).
// Plain data only: postMessage's structured clone would lose an Error's class.

export class ShellError extends Error {
  readonly code: string

  constructor(code: string, message: string) {
    super(message)
    this.name = 'ShellError'
    this.code = code
  }
}

export function isShellError(e: unknown, code: string): boolean {
  return e instanceof ShellError && e.code === code
}

export async function shellResponse(id: unknown, run: () => Promise<unknown>): Promise<Record<string, unknown>> {
  try {
    return { type: 'bevy-shell:response', id, result: await run() }
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err)
    return { type: 'bevy-shell:response', id, error, ...(err instanceof ShellError ? { code: err.code } : {}) }
  }
}

export function responseError(response: { error: string; code?: unknown }): Error {
  return typeof response.code === 'string' ? new ShellError(response.code, response.error) : new Error(response.error)
}

// On the web the app runs in the shell page's iframe. What only the top-level page can do (address bar, navigation, service worker), and anything needing the sign-in key only the shell holds, goes through the shell's message handler (src/shell/main.ts).
// A credentialless frame (the places scene embed) has no sign-in key and its parent isolates it, so the app runs there alone; app.html's guard makes the same check.

import { responseError } from './shellReply'

export const inShell = window.parent !== window && !(window as { credentialless?: boolean }).credentialless

export function postToShell(message: { type: string; [key: string]: unknown }): void {
  window.parent.postMessage(message, location.origin)
}

export function onShellMessage(type: string, handler: (message: Record<string, unknown>) => void): () => void {
  const listener = (e: MessageEvent): void => {
    if (e.source !== window.parent || e.origin !== location.origin) return
    const m = e.data as Record<string, unknown> | null
    if (m?.type === type) handler(m)
  }
  window.addEventListener('message', listener)
  return () => window.removeEventListener('message', listener)
}

const REQUEST_TIMEOUT_MS = 10_000
let nextId = 0
const pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>()
let listening = false

// Ask the shell for something and wait for its answer: `bevy-shell:request` out, the matching
// `bevy-shell:response` back. The shell answers at once (unless the request says how long it may
// take), so no answer means no shell.
export function shellRequest<T>(method: string, params?: unknown, timeoutMs = REQUEST_TIMEOUT_MS): Promise<T> {
  if (!listening) {
    listening = true
    window.addEventListener('message', (e: MessageEvent) => {
      if (e.source !== window.parent || e.origin !== location.origin) return
      const m = e.data as { type?: string; id?: number; result?: unknown; error?: string; code?: unknown } | null
      if (m?.type !== 'bevy-shell:response' || typeof m.id !== 'number') return
      const call = pending.get(m.id)
      if (!call) return
      pending.delete(m.id)
      if (m.error !== undefined) call.reject(responseError({ error: m.error, code: m.code }))
      else call.resolve(m.result)
    })
  }
  return new Promise<T>((resolve, reject) => {
    const id = nextId++
    pending.set(id, { resolve: resolve as (value: unknown) => void, reject })
    postToShell({ type: 'bevy-shell:request', id, method, params })
    setTimeout(() => {
      if (pending.delete(id)) reject(new Error(`no answer from the shell to ${method}`))
    }, timeoutMs)
  })
}

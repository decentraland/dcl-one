// The one owner of a document's uncaught-error handlers: it hands each error to exactly one reporter, chosen by the page's path.
// A reporter adds a sink; an error that has no sink to take it is dropped.

import type { PageError } from './errorReportsCommon'

export type PageErrorSink = {
  /** Whether this sink takes the errors of `pathname`; a sink without it takes every path no other sink claims. */
  owns?: (pathname: string) => boolean
  report: (error: PageError) => void
}

/** The part of a window the handlers need. */
export type PageErrorWindow = {
  location: { pathname: string }
  addEventListener(type: 'error', listener: (event: ErrorEvent) => void): void
  addEventListener(type: 'unhandledrejection', listener: (event: PromiseRejectionEvent) => void): void
}

const registries = new WeakMap<object, PageErrorSink[]>()

const sinkFor = (sinks: PageErrorSink[], pathname: string): PageErrorSink | undefined => sinks.find((sink) => sink.owns?.(pathname)) ?? sinks.find((sink) => !sink.owns)

/** Hands `error` to the sink that owns the page `win` shows, and to no other. */
export function reportPageError(win: PageErrorWindow, error: PageError): void {
  try {
    sinkFor(registries.get(win) ?? [], win.location.pathname)?.report(error)
  } catch {
    // a reporter must never throw into the page's own error path
  }
}

/** Adds `sink`, listening for the page's errors on the first one; returns the call that removes it. */
export function addPageErrorSink(win: PageErrorWindow, sink: PageErrorSink): () => void {
  let sinks = registries.get(win)
  if (!sinks) {
    sinks = []
    registries.set(win, sinks)
    // a script error without the error object or a file is a cross-origin script's, which the page cannot read
    win.addEventListener('error', (event) => {
      if (event.error == null && !event.filename) return
      reportPageError(win, { kind: 'onerror', error: event.error, message: event.message, filename: event.filename, lineno: event.lineno, colno: event.colno })
    })
    win.addEventListener('unhandledrejection', (event) => reportPageError(win, { kind: 'unhandledrejection', error: event.reason }))
  }
  const list = sinks
  list.push(sink)
  return () => {
    const at = list.indexOf(sink)
    if (at >= 0) list.splice(at, 1)
  }
}

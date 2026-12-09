// DOMAIN: the document's one owner of uncaught-error handlers: an error reaches exactly one reporter, chosen by the page's path.

import { describe, expect, it, vi } from 'vitest'
import { addPageErrorSink, reportPageError, type PageErrorWindow } from '../lib/pageErrors'

function pageWindow(pathname: string) {
  const target = new EventTarget()
  const win = Object.assign(target, { location: { pathname } }) as unknown as PageErrorWindow & EventTarget
  return win
}

const scriptError = (win: EventTarget, init: { error?: unknown; message?: string; filename?: string }): void => {
  win.dispatchEvent(Object.assign(new Event('error'), { message: '', filename: '', lineno: 0, colno: 0, ...init }))
}

describe('page error handlers', () => {
  it('gives an error to the sink that owns the path, and to no other', () => {
    const win = pageWindow('/shop/cart')
    const site = vi.fn()
    const explorer = vi.fn()
    addPageErrorSink(win, { report: explorer })
    addPageErrorSink(win, { owns: (path) => !path.startsWith('/play'), report: site })
    const error = new Error('boom')
    scriptError(win, { error, message: 'boom', filename: 'https://example.test/a.js' })
    expect(site).toHaveBeenCalledWith(expect.objectContaining({ kind: 'onerror', error }))
    expect(explorer).not.toHaveBeenCalled()
  })

  it('follows the page when the document moves between a claimed path and the default one', () => {
    const win = pageWindow('/shop')
    const site = vi.fn()
    const explorer = vi.fn()
    addPageErrorSink(win, { owns: (path) => !path.startsWith('/play'), report: site })
    addPageErrorSink(win, { report: explorer })
    scriptError(win, { error: new Error('on the shop') })
    win.location.pathname = '/play'
    scriptError(win, { error: new Error('on the player') })
    win.location.pathname = '/create'
    scriptError(win, { error: new Error('back on the site') })
    expect(site.mock.calls.map(([report]) => report.error.message)).toEqual(['on the shop', 'back on the site'])
    expect(explorer.mock.calls.map(([report]) => report.error.message)).toEqual(['on the player'])
  })

  it('drops an error no sink takes, and a script error from another origin that says nothing', () => {
    const win = pageWindow('/play')
    const site = vi.fn()
    addPageErrorSink(win, { owns: (path) => !path.startsWith('/play'), report: site })
    scriptError(win, { error: new Error('nobody owns /play here') })
    win.location.pathname = '/shop'
    scriptError(win, { message: 'Script error.' })
    expect(site).not.toHaveBeenCalled()
  })

  it('reports an unhandled rejection with its reason, and an error a boundary caught through the same choice', () => {
    const win = pageWindow('/docs')
    const site = vi.fn()
    addPageErrorSink(win, { report: site })
    win.dispatchEvent(Object.assign(new Event('unhandledrejection'), { reason: 'refused' }))
    reportPageError(win, { kind: 'caught', error: new Error('render'), flow: 'render' })
    expect(site.mock.calls.map(([report]) => [report.kind, report.flow])).toEqual([['unhandledrejection', undefined], ['caught', 'render']])
  })

  it('stops giving errors to a sink that was removed, and survives one that throws', () => {
    const win = pageWindow('/')
    const broken = vi.fn(() => {
      throw new Error('reporter bug')
    })
    const remove = addPageErrorSink(win, { report: broken })
    expect(() => scriptError(win, { error: new Error('one') })).not.toThrow()
    remove()
    scriptError(win, { error: new Error('two') })
    expect(broken).toHaveBeenCalledTimes(1)
  })
})

import '@testing-library/jest-dom/vitest'
import { cleanup } from '@testing-library/react'
import { TextDecoder, TextEncoder } from 'node:util'
import { afterEach } from 'vitest'

// jsdom's sandbox lacks the encoding classes the signing code needs.
globalThis.TextEncoder ??= TextEncoder as typeof globalThis.TextEncoder
globalThis.TextDecoder ??= TextDecoder as typeof globalThis.TextDecoder

// The dev build of a component expects the React refresh runtime of a dev page, which no test page has.
if (typeof window !== 'undefined') {
  Object.assign(window, {
    __vite_plugin_react_preamble_installed__: true,
    $RefreshReg$: () => undefined,
    $RefreshSig$: () => (type: unknown) => type
  })
}

// jsdom has no modal dialogs. A browser shows one over the page, and sends `cancel` to the last one shown for an Escape
// nothing else took, wherever the focus is.
if (typeof HTMLDialogElement !== 'undefined' && !HTMLDialogElement.prototype.showModal) {
  const shown: HTMLDialogElement[] = []
  HTMLDialogElement.prototype.showModal = function () {
    this.open = true
    shown.push(this)
  }
  HTMLDialogElement.prototype.close = function () {
    this.open = false
    if (shown.includes(this)) shown.splice(shown.indexOf(this), 1)
  }
  window.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || event.defaultPrevented) return
    const top = shown.filter(dialog => dialog.isConnected).at(-1)
    top?.dispatchEvent(new Event('cancel', { cancelable: true }))
  })
}

afterEach(cleanup)

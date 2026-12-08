// The browser SDK behind `Sdk` (errorReports.ts): only the global error handlers, with nothing the SDK
// would collect on its own (no breadcrumbs, no request or user, no sessions before the terms).

import { addBreadcrumb, captureEvent, captureException, captureSession, globalHandlersIntegration, init, makeFetchTransport, setTags, startSession, withScope } from '@sentry/browser'
import type { Sdk } from './errorReports'

/** `send` is the fetch the transport uses; a test passes its own. */
export function createBrowserSdk(send?: typeof fetch): Sdk {
  return {
    start({ dsn, release, environment, canSend, beforeSend }) {
      init({
        dsn,
        release,
        environment,
        // the default set adds DOM, console, fetch and history breadcrumbs, the page url and a session
        defaultIntegrations: false,
        integrations: [globalHandlersIntegration()],
        maxBreadcrumbs: 100,
        attachStacktrace: false,
        sendClientReports: false,
        beforeSend: (event, hint) => beforeSend(event, hint.data?.fromEngine === true),
        transport: (options) => {
          const transport = makeFetchTransport(options, send)
          // a backstop: nothing goes out unless the terms are accepted
          return { send: (envelope) => (canSend() ? transport.send(envelope) : Promise.resolve({})), flush: (timeout) => transport.flush(timeout) }
        }
      })
    },
    message({ message, logger, category }) {
      captureEvent({ message, logger, level: 'error', tags: { category } }, { data: { fromEngine: true } })
    },
    failure({ type, value, stack, level, category, mechanism }, fromEngine) {
      const error = new Error(value)
      error.name = type
      error.stack = stack
      withScope((scope) => {
        scope.setLevel(level)
        scope.setTag('category', category)
        captureException(error, { mechanism: { type: mechanism, handled: false }, data: { fromEngine } })
      })
    },
    breadcrumb: addBreadcrumb,
    setTags,
    startSession() {
      startSession({ ignoreDuration: true })
      captureSession()
    }
  }
}

export const browserSdk: Sdk = createBrowserSdk()

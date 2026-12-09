// The browser SDK behind `Sdk` (errorReportsCommon.ts): one client and scope of its own per call, never the SDK's globals,
// so two reporters on a page keep their events, tags and breadcrumbs apart. It installs no handlers and collects nothing itself.

import { BrowserClient, captureSession, defaultStackParser, makeFetchTransport, Scope, startSession, withIsolationScope, withScope } from '@sentry/browser'
import type { Sdk } from './errorReportsCommon'

/** `send` is the fetch the transport uses; a test passes its own. */
export function createBrowserSdk(send?: typeof fetch): Sdk {
  let scope: Scope | undefined
  let maxBreadcrumbs = 100

  return {
    start({ dsn, release, environment, canSend, beforeSend, maxBreadcrumbs: max = 100 }) {
      maxBreadcrumbs = max
      const client = new BrowserClient({
        dsn,
        release,
        environment,
        // no integration: each adds breadcrumbs, the page url, a session or handlers of its own
        integrations: [],
        stackParser: defaultStackParser,
        maxBreadcrumbs: max,
        attachStacktrace: false,
        sendClientReports: false,
        beforeSend: (event, hint) => beforeSend(event, hint.data?.fromEngine === true),
        transport: (options) => {
          const transport = makeFetchTransport(options, send)
          // a backstop: nothing goes out unless the reporter allows it
          return { send: (envelope) => (canSend() ? transport.send(envelope) : Promise.resolve({})), flush: (timeout) => transport.flush(timeout) }
        }
      })
      scope = new Scope()
      scope.setClient(client)
      client.init()
    },
    failure({ type, value, stack, level, category, mechanism }, fromEngine) {
      if (!scope) return
      const error = new Error(value)
      error.name = type
      error.stack = stack
      const own = scope.clone()
      own.setLevel(level)
      own.setTag('category', category)
      own.captureException(error, { mechanism: { type: mechanism, handled: false }, data: { fromEngine } })
    },
    caught(error, { level, mechanism, handled, tags, extras }) {
      if (!scope) return
      const own = scope.clone()
      own.setLevel(level)
      if (tags) own.setTags(tags)
      if (extras) own.setExtras(extras)
      own.captureException(error, { mechanism: { type: mechanism, handled } })
    },
    breadcrumb(crumb) {
      scope?.addBreadcrumb(crumb, maxBreadcrumbs)
    },
    setTags(tags) {
      scope?.setTags(tags)
    },
    startSession() {
      if (!scope) return
      // the SDK keeps a session on the isolation scope: one of its own for this call, then moved to ours
      const holder = new Scope()
      withIsolationScope(holder, () =>
        withScope(scope!, () => {
          startSession({ ignoreDuration: true })
          captureSession()
        })
      )
      scope.setSession(holder.getSession())
    }
  }
}

export const browserSdk: Sdk = createBrowserSdk()

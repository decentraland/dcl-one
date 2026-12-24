// The signing panel's script (src/start/sign_flow.js) under a stand-in page:
// what the Sign button does when the page cannot show the wallet in its bar.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'

const source = readFileSync(new URL('../src/start/sign_flow.js', import.meta.url), 'utf8')
const ADDRESS = '0x1111111111111111111111111111111111111111'

function harness({ accounts = [ADDRESS], rememberWallet }) {
  const element = (extra = {}) => ({
    dataset: {},
    hidden: true,
    style: {},
    classList: { contains: () => false },
    listeners: {},
    addEventListener(name, handler) {
      this.listeners[name] = handler
    },
    appendChild() {},
    ...extra,
  })
  const panel = element({
    dataset: { entityId: 'bafkreientity', api: 'http://localhost:8000/deploy/sign', deepLink: 'decentraland://x' },
  })
  const elements = { 'sign-panel': panel, 'sign-go': element(), 'sign-status': element() }
  const wallet = []
  const requests = []
  const settled = new Promise((resolve) => {
    runInNewContext(source, {
      document: { getElementById: (id) => elements[id] ?? null, createElement: () => element() },
      location: { href: 'http://localhost:8000/deploy', hash: '' },
      window: {
        ethereum: {
          request: async ({ method, params }) => {
            wallet.push(method)
            return method === 'eth_requestAccounts' ? accounts : `signature of ${params[0]}`
          },
        },
        __signSettled: resolve,
      },
      URL,
      URLSearchParams,
      setTimeout: () => 0,
      clearTimeout() {},
      pageAuthHeaders: () => ({}),
      pageToast() {},
      parsePage: () => ({ getElementById: () => panel }),
      pageRememberWallet: rememberWallet,
      fetch: async (url, init = {}) => {
        requests.push({ url, method: init.method ?? 'GET', body: init.body })
        if (url.endsWith('/preflight')) return { ok: true, json: async () => ({ verdict: 'may' }) }
        if (url.endsWith('/progress')) return { ok: true, json: async () => ({ phase: 'idle' }) }
        if (url.endsWith('/deploy/sign')) return { ok: true, json: async () => ({ ok: true, message: 'published' }) }
        return { ok: true, text: async () => '' }
      },
    })
  })
  return { elements, wallet, requests, settled }
}

test('a page that cannot remember the wallet still asks for the signature and sends it', async () => {
  let asked = 0
  const h = harness({
    rememberWallet: async () => {
      asked += 1
      throw new Error('stale or missing token')
    },
  })
  await h.elements['sign-go'].listeners.click()
  await h.settled
  assert.equal(asked, 1)
  assert.deepEqual(h.wallet, ['eth_requestAccounts', 'personal_sign'])
  const sent = h.requests.find((r) => r.url.endsWith('/deploy/sign') && r.method === 'POST')
  assert.ok(sent, 'the signed deployment was sent')
  assert.deepEqual(JSON.parse(sent.body), {
    address: ADDRESS,
    signature: 'signature of bafkreientity',
    entityId: 'bafkreientity',
    deleteSignature: null,
  })
  assert.match(h.elements['sign-status'].textContent, /published/)
})

test('a wallet that returns no account stops before any signature', async () => {
  const h = harness({ accounts: [], rememberWallet: async () => {} })
  await h.elements['sign-go'].listeners.click()
  await h.settled
  assert.deepEqual(h.wallet, ['eth_requestAccounts'])
  assert.equal(h.requests.some((r) => r.url.endsWith('/deploy/sign')), false)
  assert.match(h.elements['sign-status'].textContent, /The wallet returned no account/)
})

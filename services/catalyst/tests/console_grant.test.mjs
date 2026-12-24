// Run from the repository root with node --test services/catalyst/tests/console_grant.test.mjs.
import assert from 'node:assert/strict'
import { webcrypto } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'

const html = readFileSync('services/catalyst/src/ops/admin/console.html', 'utf8')
const script = html.slice(html.indexOf('(function(){', html.indexOf('// Operator controls')), html.lastIndexOf('</script>'))

// Each load discards the DOM and script globals, retaining only this tab's storage.
function load(storage, post, actor = 'operator') {
  const button = { addEventListener(_, fn) { this.click = fn } }
  const output = { classList: { add() {}, remove() {} } }
  const elements = Object.entries({
    address: '', amount: '', reason: '', annotation: '', operationId: ''
  }).map(([name, value]) => ({ name, value, select() {} }))
  elements.namedItem = name => elements.find(input => input.name === name)
  const form = {
    elements, matches: () => true, closest: () => form,
    getAttribute: name => name === 'data-admin-action' ? '/admin/api/credits/grant' : null,
    querySelector: name => name === '[data-new-grant-id]' ? button : output,
    addEventListener(_, fn) { this.submit = () => fn({ preventDefault() {} }) }
  }
  button.form = form
  runInNewContext(script, {
    document: {
      getElementById: id => id === 'admin-who' ? { textContent: actor } : null,
      querySelectorAll: selector => {
        if (selector === '[data-new-grant-id]') return [button]
        return selector === 'form[data-admin-action]' ? [form] : []
      }
    },
    sessionStorage: {
      getItem: key => storage.get(key) ?? null,
      setItem: (key, value) => storage.set(key, value),
      removeItem: key => storage.delete(key)
    },
    crypto: webcrypto, TextEncoder, btoa,
    window: { confirm: () => true, addEventListener() {} },
    fetch: async (url, opts) => opts.method === 'POST' ? post(JSON.parse(opts.body)) : { ok: false }
  })
  return { button, form, output, id: elements.namedItem('operationId') }
}

test('reload during dispatch and after an uncertain reply preserves one confirmed operation', async () => {
  const storage = new Map()
  const sent = []
  const started = Promise.withResolvers()
  const first = load(storage, body => {
    sent.push(body)
    started.resolve()
    return new Promise(() => {})
  })
  for (const [name, value] of Object.entries({address:'recipient', amount:'7', reason:'sensitive reason', annotation:'private note'})) {
    first.form.elements.namedItem(name).value = value
  }
  first.button.click()
  const id = first.id.value
  first.form.submit()
  await started.promise
  assert.equal(storage.size, 1)
  assert.equal(first.button.disabled, true)
  assert.equal(load(storage, () => assert.fail(), 'other').id.value, '')
  const retry = load(storage, body => {
    sent.push(body)
    throw Error('lost response')
  })
  assert.equal(retry.id.value, id)
  assert.equal(retry.button.disabled, true)
  for (const name of ['address', 'amount', 'reason', 'annotation', 'operationId']) {
    assert.equal(retry.form.elements.namedItem(name).value, sent[0][name])
    assert.equal(retry.form.elements.namedItem(name).readOnly, true)
  }
  retry.button.click()
  assert.equal(retry.id.value, id)
  await retry.form.submit()
  assert.deepEqual(sent[0], sent[1])
  const refused = load(storage, () => ({ ok: false, status: 403, json: async () => ({ ok: false }) }))
  assert.equal(refused.id.value, id)
  await refused.form.submit()
  const last = load(storage, body => {
    sent.push(body)
    return { ok: true, json: async () => ({ ok: true, body: { applied: '7', address: 'recipient', creditId: 'receipt' } }) }
  })
  assert.equal(last.id.value, id)
  last.form.elements.namedItem('amount').value = '8'
  await last.form.submit()
  assert.equal(sent.length, 2)
  last.form.elements.namedItem('amount').value = '7'
  await last.form.submit()
  assert.deepEqual(sent[0], sent[2])
  assert.equal(last.button.disabled, false)
  assert.equal(storage.size, 0)
  assert.equal(load(storage, () => assert.fail()).id.value, '')
})

test('cannot post without saving the operation first', async () => {
  let sent = false
  const page = load({ get: () => null, set() { throw Error('quota') } }, () => { sent = true })
  for (const [name, value] of Object.entries({address:'recipient', amount:'7', reason:'reason'})) {
    page.form.elements.namedItem(name).value = value
  }
  page.button.click()
  await page.form.submit()
  assert.equal(sent, false)
  assert.match(page.output.textContent, /storage/)
})

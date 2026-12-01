import assert from 'node:assert/strict'
import { createServer } from 'node:http'

// Run alongside the SDK preview when two renderers must never share a comms room.
// Point smoke.mjs at the printed address using MM_TEST_REALM.
const origin = 'https://worlds-content-server.decentraland.zone'
const entity = 'bafkreihnyn74lk7pdaag3kxzoojba5y2uiotjlvg73drqryxctpzzpeahy'
const port = Number(process.argv[2] ?? 8135)
assert(Number.isInteger(port) && port > 0 && port < 65536, 'Invalid localhost port')
const realm = `http://127.0.0.1:${port}`

async function getJson(url) {
  const response = await fetch(url)
  if (!response.ok) throw Error(`${url} returned ${response.status}`)
  return response.json()
}

const [about, track] = await Promise.all([
  getJson(`${origin}/world/sdk7testscenes.dcl.eth/about`),
  getJson(`${origin}/contents/${entity}`),
])
assert.equal(track.metadata.display.title, 'Locomotion Track')
assert.equal(track.metadata.scene.base, '20,40')
about.configurations.realmName = realm
about.configurations.scenesUrn = [`urn:decentraland:entity:${entity}?=&baseUrl=${origin}/contents/`]
about.comms = { healthy: true, protocol: 'v3', fixedAdapter: 'offline:offline', adapter: 'fixed-adapter:offline:offline' }
const manifest = JSON.stringify(about)

createServer((req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*')
  res.setHeader('Access-Control-Allow-Private-Network', 'true')
  res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS')
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type')
  res.setHeader('Content-Type', 'application/json')
  if (req.method === 'OPTIONS') { res.writeHead(204); res.end() }
  else if (['GET', 'HEAD'].includes(req.method) && req.url.split('?')[0] === '/about') res.end(manifest)
  else { res.writeHead(404); res.end('{}') }
}).listen(port, '127.0.0.1', () => console.log(realm))

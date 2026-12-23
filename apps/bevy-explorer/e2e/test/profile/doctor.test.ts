// What the doctor makes of a machine and of the client in the lobby.
import assert from 'node:assert/strict'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { beforeEach, describe, it } from 'node:test'
import { clientFindings, type Finding, findingLine, freeGiB, type Lobby, type Machine, machineFindings } from '../../profile/doctor.ts'

const states = (findings: Finding[]): string[] => findings.map(({ state }) => state)

describe('when a machine is examined', () => {
  let machine: Machine

  beforeEach(() => {
    machine = { node: 'v24.18.0', chrome: '/chrome', freeGiB: 80, loadPerCore: 0.2 }
  })

  it('should find nothing wrong with a good one', () => {
    assert.deepEqual(states(machineFindings(machine)), ['ok', 'ok', 'ok', 'ok'])
  })

  it('should not stop at a system that tells no load', () => {
    assert.deepEqual(states(machineFindings({ ...machine, loadPerCore: null })), ['ok', 'ok', 'ok', 'ok'])
  })

  for (const [what, change, state, fix] of [
    ['an old Node', { node: 'v22.9.0' }, 'problem', /Node 24/],
    ['no Chrome', { chrome: undefined }, 'problem', /CHROME_PATH/],
    ['a full disk', { freeGiB: 1.2 }, 'warning', /free 5 GiB/],
    ['a busy computer', { loadPerCore: 0.9 }, 'warning', /close what keeps it busy/]
  ] as const) {
    it(`should tell of ${what}, and what to do`, () => {
      const [found, ...more] = machineFindings({ ...machine, ...change }).filter((finding) => finding.state !== 'ok')
      assert.equal(found?.state, state)
      assert.match(found?.fix ?? '', fix)
      assert.equal(more.length, 0)
    })
  }
})

describe('when the client in the lobby is examined', () => {
  let lobby: Lobby

  beforeEach(() => {
    lobby = {
      facts: { version: 'bevy-web-1', browser: 'Chrome/159', guest: 'reused', optimized: true },
      display: { gpu: 'ANGLE (Apple M5)', width: 1280, height: 713, pixelRatio: 2 },
      memory: { rendererMiB: 900, gpuProcessMiB: 400, browserMiB: 1500 },
      notes: []
    }
  })

  it('should find nothing wrong with a good one', () => {
    assert.deepEqual(new Set(states(clientFindings(lobby))), new Set(['ok']))
  })

  describe('and it is the live page, which tells no optimization', () => {
    beforeEach(() => {
      lobby.facts = { ...lobby.facts, optimized: null }
    })

    it('should find nothing wrong', () => {
      assert.deepEqual(new Set(states(clientFindings(lobby))), new Set(['ok']))
    })
  })

  for (const [what, change, state, says] of [
    ['a build that is not optimized', { facts: { version: 'bevy-web-1', browser: 'Chrome/159', guest: 'reused', optimized: false } }, 'warning', /not optimized/],
    ['a browser without a GPU', { display: { gpu: 'Google SwiftShader', width: 1, height: 1, pixelRatio: 1 } }, 'problem', /without a GPU/],
    ['memory that is not told, with the reason', { memory: { rendererMiB: null, gpuProcessMiB: 4, browserMiB: null }, notes: ['footprint failed'] }, 'warning', /footprint failed/],
    ['a new profile', { facts: { version: 'bevy-web-1', browser: 'Chrome/159', guest: 'new', optimized: true } }, 'warning', /profile is new/]
  ] as const) {
    it(`should tell of ${what}`, () => {
      const [found, ...more] = clientFindings({ ...lobby, ...change }).filter((finding) => finding.state !== 'ok')
      assert.equal(found?.state, state)
      assert.match(found?.what ?? '', says)
      assert.equal(more.length, 0)
    })
  }
})

describe('when a finding is told', () => {
  it('should put what to do under it', () => {
    assert.equal(findingLine({ state: 'warning', what: 'busy', fix: 'wait' }), '  warning  busy\n           → wait')
  })
})

describe('when the free space of a folder is read', () => {
  it('should look where the folder will be', async () => {
    assert.ok((await freeGiB(path.join(tmpdir(), 'not', 'there', 'yet'))) > 0)
  })
})

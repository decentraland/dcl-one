// captures/capture.ts walking flows (test/consumer/captures-flows.tsx): real input reaches each step, the network is
// held, and a flow that breaks a rule is refused with what it broke.
import { mkdtemp, rm, stat } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { capture } from '../captures/capture'
import { parseCaptureArgs } from '../captures/options'
import { HARNESS_START_TIMEOUT } from './harness-timeout'

let scratch: string
beforeAll(async () => {
  scratch = await mkdtemp(path.join(tmpdir(), 'captures-flows-test-'))
})
afterAll(() => rm(scratch, { recursive: true, force: true }))

const quiet = () => undefined
const run = (flows: string, { viewports = 'desktop', search = '', out = 'out' } = {}) =>
  capture(
    parseCaptureArgs(
      ['--scale', '1', '--viewports', viewports, '--views', flows],
      path.join(scratch, out)
    ),
    { log: quiet, entry: 'test/consumer/captures-flows.tsx', search }
  )

describe('when a flow keeps the rules', () => {
  it(
    'should walk each step by click, tap, typing, a key, an answer, a released gate and a handoff, at each viewport',
    async () => {
      const manifest = await run('test/flow/walk,test/flow/host,test/flow/fresh', {
        viewports: 'desktop,mobile'
      })
      const walk = manifest.captures.filter((entry) => entry.flow === 'test/flow/walk')
      expect(walk.map((entry) => `${entry.viewport} ${entry.file}`)).toEqual(
        ['desktop', 'mobile'].flatMap((viewport) =>
          [
            '01-start',
            '02-typed',
            '03-answered',
            '04-waiting',
            '05-confirmed',
            '06-escaped',
            '07-left'
          ].map((step) => `${viewport} ${viewport}/test/flow/walk/${step}.png`)
        )
      )
      const last = walk.filter((entry) => entry.step === 'left')
      expect(last.map((entry) => [entry.handoff, entry.effects])).toEqual(
        Array(2).fill([
          'https://docs.example.com/guide',
          { typed: 'Ada', answered: 7, confirmed: true, escaped: true }
        ])
      )
      expect(
        manifest.captures
          .filter((entry) => entry.flow === 'test/flow/host')
          .map((entry) => entry.handoff ?? null)
      ).toEqual([null, 'host:sign-in', null, 'host:sign-in'])
    },
    HARNESS_START_TIMEOUT * 3
  )

  it(
    'should take a window the page opens as a handoff, without loading it',
    async () => {
      const manifest = await run('test/flow/popup')
      expect(manifest.captures.map((entry) => entry.handoff ?? null)).toEqual([
        null,
        'https://docs.example.com/guide'
      ])
    },
    HARNESS_START_TIMEOUT * 2
  )

  it(
    'should tap on a phone and click on a desktop',
    async () => {
      expect((await run('test/flow/tapped', { viewports: 'mobile' })).captures).toHaveLength(2)
      expect((await run('test/flow/clicked')).captures).toHaveLength(2)
    },
    HARNESS_START_TIMEOUT * 3
  )

  it(
    'should click as a pointer does and press Tab as a keyboard does: only the key draws the focus ring',
    async () => {
      const manifest = await run('test/flow/focus')
      expect(manifest.captures.map((entry) => entry.step)).toEqual(['start', 'clicked', 'tabbed'])
    },
    HARNESS_START_TIMEOUT * 2
  )
})

describe('when a flow breaks a rule', () => {
  it.each([
    [
      'clicks a target the page lacks',
      'missing-target',
      'step 2 (nowhere): button "Nowhere" is missing'
    ],
    [
      'clicks a name two targets share',
      'ambiguous',
      'step 2 (twin): button "Twin" matches 2 elements'
    ],
    ['clicks a disabled target', 'disabled', 'step 2 (off): button "Off" is disabled'],
    [
      'clicks a target something covers',
      'covered',
      'step 2 (under): button "Under" is covered by div[data-testid=veil]'
    ],
    ['expects a text its step never shows', 'never-shown', 'step 2 (go):\ndoes not show "Arrived"'],
    [
      'leaves the app on a step that does not hand off',
      'early-handoff',
      'step 2 (docs):\nleft the app for https://docs.example.com/guide'
    ],
    [
      'leaves for another place than its step says',
      'wrong-handoff',
      'step 2 (docs):\nhanded off to https://docs.example.com/guide, not https://docs.example.com/other'
    ],
    [
      'says a step hands off where it stays',
      'no-handoff',
      'step 2 (go): did not hand off to https://docs.example.com/guide'
    ],
    ['makes a request its scenario does not answer', 'unanswered', 'not found: /api/unknown'],
    ['logs a console error', 'noisy', 'console error: The click broke something'],
    [
      'fails as it releases a gate',
      'late',
      'desktop test/flow/late step 1 (start): as it released late:\nconsole error: The release broke something'
    ],
    [
      'does other than its effects say',
      'wrong-effects',
      'the flow did {"clicked":1}, not {"clicked":2}'
    ]
  ])(
    'should refuse one that %s, naming it, and write no manifest',
    async (_, flow, message) => {
      await expect(run(`test/flow/${flow}`, { out: 'failing' })).rejects.toThrow(message)
      await expect(stat(path.join(scratch, 'failing', 'manifest.json'))).rejects.toThrow()
    },
    HARNESS_START_TIMEOUT * 2
  )

  it(
    'should refuse an error as its effects are read, and keep no image of that step',
    async () => {
      await expect(run('test/flow/noisy-effects', { out: 'failing' })).rejects.toThrow(
        'desktop test/flow/noisy-effects step 1 (start): while it was captured:\nconsole error: Reading the effects broke something'
      )
      await expect(
        stat(
          path.join(scratch, 'failing', 'desktop', 'test', 'flow', 'noisy-effects', '01-start.png')
        )
      ).rejects.toThrow()
    },
    HARNESS_START_TIMEOUT * 2
  )

  it(
    "should refuse an error as the page loads, as its flow's first step",
    async () => {
      await expect(run('test/flow/walk', { search: 'loud', out: 'failing' })).rejects.toThrow(
        'desktop test/flow/walk step 1 (start):\nconsole error: Loading broke something'
      )
    },
    HARNESS_START_TIMEOUT * 2
  )

  it(
    'should refuse a request to another origin before it leaves the machine',
    async () => {
      let hits = 0
      const other = createServer((_, response) => {
        hits++
        response.end('reached')
      })
      await new Promise<void>((resolve) => other.listen(0, '127.0.0.1', resolve))
      const { port } = other.address() as AddressInfo
      try {
        await expect(
          run('test/flow/leak', { search: `leak=${port}`, out: 'failing' })
        ).rejects.toThrow(`request failed: http://127.0.0.1:${port}/hit`)
        expect(hits).toBe(0)
      } finally {
        await new Promise((resolve) => other.close(resolve))
      }
    },
    HARNESS_START_TIMEOUT * 2
  )
})

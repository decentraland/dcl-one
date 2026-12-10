import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { runBin } from './bin.helpers'

describe('when a command of an installed package is run', () => {
  describe('and the command runs to an exit status', () => {
    it('should return what it printed and its status', () => {
      const { stdout, status } = runBin('typescript', 'tsc', ['--version'])

      expect([status, stdout]).toEqual([0, expect.stringMatching(/^Version \d/)])
    })
  })

  describe('and the folder to run it in does not exist', () => {
    it('should throw with the reason the command did not run', () => {
      expect(() =>
        runBin('typescript', 'tsc', ['--version'], path.join(os.tmpdir(), 'dcl-ui-absent-folder'))
      ).toThrow(/^tsc did not run: /)
    })
  })
})

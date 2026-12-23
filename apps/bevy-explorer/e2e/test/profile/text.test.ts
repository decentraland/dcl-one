// Text that strangers wrote, made fit to print.
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { oneLine, printable } from '../../profile/text.ts'

describe('when a text from outside is printed', () => {
  for (const [what, text, shown] of [
    ['what moves the cursor', 'a\u001b[2Jb\rc\u009bd', 'a[2Jbcd'],
    ['what turns the reading order around', 'a\u202eb\u2066c', 'abc'],
    ['letters that show as nothing', 'a\u{e0041}\u{e0042}b', 'ab']
  ] as const) {
    it(`should leave out ${what}`, () => assert.equal(printable(text), shown))
  }

  it('should keep lines, tabs and other scripts', () => {
    assert.equal(printable('one\n\ttwo é 日本 👋'), 'one\n\ttwo é 日本 👋')
  })

  it('should make it one line where it is part of one', () => {
    assert.equal(oneLine(' Plaza\n! a line of its own\u2028and more '), 'Plaza ! a line of its own and more')
  })
})

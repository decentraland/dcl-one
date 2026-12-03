import { describe, expect, it } from 'vitest'
import { isContactEmail } from './bugReport'

// The same cases as the engine's `a_report_needs_a_description_and_a_valid_email_if_any`.
describe('bug report contact', () => {
  it.each([
    ['player@example.com', true],
    ['a@b.co', true],
    ['player', false],
    ['player@example', false],
    ['two words@example.com', false],
    ['a@b@c.co', false],
    ['a@.b.co', false]
  ])('takes %s as an email: %s', (value, ok) => {
    expect(isContactEmail(value)).toBe(ok)
  })
})

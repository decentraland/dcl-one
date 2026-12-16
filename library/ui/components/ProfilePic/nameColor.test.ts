import { describe, expect, it } from 'vitest'
import { contrastRatio, mixWithWhite, readableOnDark, textToneOn } from './nameColor'

const surface = '#4c147c'
const hover = mixWithWhite(surface, 0.1)

describe('when a member colour is too dark for the brand surface', () => {
  it('should lift a blue toward white until it reads on the surface and its hover', () => {
    expect(contrastRatio('#405eff', surface)).toBeLessThan(4.5)
    const lifted = readableOnDark('#405eff', [surface, hover])
    expect(lifted).not.toBe('#405eff')
    expect(contrastRatio(lifted, surface)).toBeGreaterThanOrEqual(4.5)
    expect(contrastRatio(lifted, hover)).toBeGreaterThanOrEqual(4.5)
  })
})

describe('when a member colour already reads on the brand surface', () => {
  it('should keep it as given', () => {
    expect(readableOnDark('#a1ff40', [surface, hover])).toBe('#a1ff40')
  })
})

describe('when the colour is not hex', () => {
  it('should keep it as given', () => {
    expect(readableOnDark('var(--x)', [surface])).toBe('var(--x)')
    expect(textToneOn('var(--x)', '#43404a')).toBe('light')
  })
})

describe('when choosing initials over a member colour', () => {
  it('should use dark initials on a bright green and white ones on a blue', () => {
    expect(textToneOn('#a1ff40', '#43404a')).toBe('dark')
    expect(textToneOn('#405eff', '#43404a')).toBe('light')
  })
})

import { describe, expect, it } from 'vitest'
import { contrastRatio, mixColors, mixWithWhite, readableOnDark, textToneOn } from './nameColor'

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
    expect(textToneOn('var(--x)')).toBe('light')
  })
})

describe('when choosing initials over a member colour', () => {
  it('keeps initials readable across all six segments of the member palette', () => {
    // HSV at 75% saturation and full value has one full channel, one at 25% and one varying.
    for (let channel = 64; channel <= 255; channel++) {
      const hex = channel.toString(16)
      for (const rgb of [
        `ff${hex}40`,
        `${hex}ff40`,
        `40ff${hex}`,
        `40${hex}ff`,
        `${hex}40ff`,
        `ff40${hex}`
      ]) {
        const background = '#' + rgb
        const ink = textToneOn(background) === 'dark' ? '#000' : '#fff'
        expect(contrastRatio(ink, background), background).toBeGreaterThanOrEqual(4.5)
      }
    }
  })

  it('should use dark initials on a bright green and white ones on a blue', () => {
    expect(textToneOn('#a1ff40')).toBe('dark')
    expect(textToneOn('#405eff')).toBe('light')
  })

  it('composites the glow in the same colour space as the modal', () => {
    expect(mixColors('#4c147c', '#ff4bed', 0.252)).toBe('#792298')
    expect(mixColors('#fff', 'var(--x)', 0.5)).toBe('#fff')
  })
})

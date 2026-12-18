import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import { contrastRatio } from '../../../components/ProfilePic/nameColor'
import { ProfileHeader } from './ProfileHeader'

const header = (nameColor: string) => {
  render(
    <ProfileHeader
      address="0x00000000000000000000000000000000000000aa"
      addressLabel="0x0000...00aa"
      name="Member"
      nameColor={nameColor}
      hasClaimedName
    />
  )
  return screen.getByRole('banner').style.getPropertyValue('--name-color')
}

describe('ProfileHeader name colour', () => {
  it('lifts a colour that does not read on the profile gradient until it does', () => {
    const shown = header('#6340ff')
    expect(shown).not.toBe('#6340ff')
    expect(contrastRatio(shown, '#7434b1')).toBeGreaterThanOrEqual(4.5)
    expect(contrastRatio(shown, '#481c6c')).toBeGreaterThanOrEqual(4.5)
  })

  it('keeps a colour that already reads', () => {
    expect(header('#ffffff')).toBe('#ffffff')
  })

  it('passes on a value that is not a hex colour', () => {
    expect(header('rebeccapurple')).toBe('rebeccapurple')
  })
})

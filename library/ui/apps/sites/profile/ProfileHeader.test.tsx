import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'

import { contrastRatio } from '../../../components/ProfilePic/nameColor'
import { SitesLocaleContext } from '../chrome/sites-locale'
import { ProfileHeader } from './ProfileHeader'
import { PROFILE_GRADIENT } from './profileGradient'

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

describe('Profile address copy', () => {
  it.each([true, false])(
    'shows and announces the Spanish clipboard result (allowed: %s)',
    async (allowed) => {
      const user = userEvent.setup()
      const write = vi.spyOn(navigator.clipboard, 'writeText')
      if (!allowed) write.mockRejectedValueOnce(new Error('Denied'))
      render(
        <SitesLocaleContext.Provider value={{ locale: 'es', onSelect: () => {} }}>
          <ProfileHeader
            address="0xabc"
            addressLabel="0xabc"
            name="Member"
            nameColor="#ffffff"
            hasClaimedName
          />
        </SitesLocaleContext.Provider>
      )
      await user.click(screen.getByRole('button', { name: 'Copiar dirección' }))
      expect(write).toHaveBeenCalledWith('0xabc')
      const message = allowed ? '¡Dirección copiada!' : 'No se pudo copiar la dirección'
      expect(screen.getByRole('status')).toHaveTextContent(message)
      expect(screen.getByText(message, { selector: '[aria-hidden="true"]' })).toBeTruthy()
      write.mockRestore()
    }
  )
})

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

describe('the profile gradient the name colour is checked against', () => {
  it('matches the stops profile-tokens.css declares', () => {
    const css = readFileSync(join(process.cwd(), 'apps/sites/profile-tokens.css'), 'utf8')
    const stop = (name: string) =>
      new RegExp(`--dcl-profile-gradient-${name}:\\s*(#[0-9a-f]{6})`, 'i').exec(css)?.[1]
    expect(PROFILE_GRADIENT).toEqual({
      start: stop('start'),
      middle: stop('middle'),
      end: stop('end')
    })
  })
})

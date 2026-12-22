// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ReactNode } from 'react'
import { afterEach, describe, expect, it } from 'vitest'

import { SitesLocaleContext, type SitesLocale } from '../chrome/sites-locale'
import { ProfileReferrals } from './ProfileReferrals'

afterEach(cleanup)

const NO_OP = () => {}

const JOURNEY = {
  accepted: 6,
  // Below the first tier, so it unlocked since the last visit and shows as new.
  viewed: 4,
  rewardImages: {},
  tiers: [
    { invites: 5, reward: 'Reward A', rarity: 'epic' as const },
    { invites: 10, reward: 'Reward B', rarity: 'mythic' as const }
  ],
  goal: 10,
  remaining: 4,
  fraction: 0.6
}

function referrals(
  locale: SitesLocale | null,
  state: Partial<{ journey: typeof JOURNEY; requireSignIn: boolean; failed: boolean }>
) {
  const page: ReactNode = (
    <ProfileReferrals
      journey={state.journey}
      profileAddress="0xabc"
      inviteUrl="https://example.org/?referrer=0xabc"
      shareHref="https://twitter.com/intent/tweet"
      termsHref="/referral-terms"
      onShown={NO_OP}
      requireSignIn={state.requireSignIn ?? false}
      failed={state.failed ?? false}
      retrying={false}
      onRetry={NO_OP}
    />
  )
  return render(
    locale ? (
      <SitesLocaleContext.Provider value={{ locale, onSelect: NO_OP }}>
        {page}
      </SitesLocaleContext.Provider>
    ) : (
      page
    )
  )
}

describe('ProfileReferrals language', () => {
  it("writes the hero, the journey and each tier in the site's language", async () => {
    referrals('es', { journey: JOURNEY })
    expect(screen.getByRole('heading', { name: 'Decentraland es mejor con amigos' })).toBeTruthy()
    expect(screen.getByRole('heading', { name: 'Tu camino de recompensas' })).toBeTruthy()
    expect(screen.getByText('6 amigos se unieron', { exact: false })).toBeTruthy()
    expect(screen.getByText('Faltan 4 amigos para tu próxima recompensa')).toBeTruthy()
    expect(screen.getByRole('progressbar', { name: 'Camino de recompensas' })).toBeTruthy()
    expect(screen.getByText('Épico')).toBeTruthy()
    expect(screen.getByText('Mítico')).toBeTruthy()
    expect(screen.getByText('Nueva')).toBeTruthy()
    await userEvent.setup().click(screen.getByRole('button', { name: 'Copiar enlace' }))
    expect(await screen.findByText('¡Copiado!')).toHaveAttribute('aria-hidden', 'true')
    await userEvent.setup().click(screen.getByRole('button', { name: 'Cómo funciona' }))
    expect(screen.getAllByRole('listitem').map((item) => item.textContent)).toContain(
      '2Tus amigos descargan Decentraland y entran en 3 días distintos.'
    )
  })

  it('places the terms link where the language puts it', async () => {
    referrals('ko', { journey: JOURNEY })
    await userEvent.setup().click(screen.getByRole('button', { name: '추천 프로그램 세부 정보' }))
    expect(screen.getByRole('link', { name: '이용 약관' }).parentElement?.textContent).toMatch(
      /이용 약관을 참조하세요\.$/
    )
  })

  it('writes the sign-in and failure notes in the site language', () => {
    referrals('fr', { requireSignIn: true })
    expect(
      screen.getByText('Connectez-vous pour inviter des amis et débloquer des récompenses.')
    ).toBeTruthy()
    cleanup()
    referrals('fr', { failed: true })
    expect(screen.getByRole('alert')).toHaveTextContent(
      'Les récompenses de parrainage sont indisponibles pour le moment.'
    )
    expect(screen.getByRole('button', { name: 'Réessayer' })).toBeTruthy()
  })

  it('stays in English outside a Sites locale provider', () => {
    referrals(null, { journey: { ...JOURNEY, accepted: 10, remaining: 0 } })
    expect(screen.getByText('Every reward unlocked')).toBeTruthy()
    expect(screen.getByText('10 Friends Joined', { exact: false })).toBeTruthy()
  })
})

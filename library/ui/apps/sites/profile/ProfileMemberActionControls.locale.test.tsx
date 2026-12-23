// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ComponentProps, ReactNode } from 'react'
import { afterEach, describe, expect, it } from 'vitest'

import { SitesLocaleContext, type SitesLocale } from '../chrome/sites-locale'
import { ProfileMemberActionControls } from './ProfileMemberActionControls'

afterEach(cleanup)

const NO_OP = () => {}

function inLocale(locale: SitesLocale, children: ReactNode) {
  return render(
    <SitesLocaleContext.Provider value={{ locale, onSelect: NO_OP }}>
      {children}
    </SitesLocaleContext.Provider>
  )
}

type ControlProps = ComponentProps<typeof ProfileMemberActionControls>

function controls(props: Partial<ControlProps> = {}) {
  return (
    <ProfileMemberActionControls
      signedIn
      state="none"
      friendshipFailed={false}
      blockingFailed={false}
      blockListReady
      retrying={false}
      blockingPending={false}
      shareUrl="https://example.org/profile/0xabc"
      notice={null}
      retry={NO_OP}
      act={NO_OP}
      setBlock={NO_OP}
      onSignIn={NO_OP}
      onDismissNotice={NO_OP}
      {...props}
    />
  )
}

describe('Member friendship controls language', () => {
  it("labels the shared friendship button and the Block action in the site's language", async () => {
    inLocale('ko', controls())
    expect(screen.getByRole('button', { name: /친구 추가/ })).toBeTruthy()
    await userEvent.setup().click(screen.getByRole('button', { name: '더 보기' }))
    expect(screen.getByRole('menuitem', { name: '사용자 차단' })).toBeTruthy()
  })

  it('names the Accept and Reject controls of a received request in the site language', () => {
    inLocale('zh', controls({ state: 'request_received' }))
    expect(screen.getByRole('button', { name: '接受好友请求' })).toBeTruthy()
    expect(screen.getByRole('button', { name: '拒绝好友请求' })).toBeTruthy()
  })

  it('names the dismiss button on an error notice', () => {
    inLocale('fr', controls({ notice: { kind: 'error', text: 'Erreur' } }))
    expect(screen.getByRole('button', { name: 'Fermer' })).toBeTruthy()
  })

  it('writes the failed friendship read and its retry in the site language', () => {
    inLocale('fr', controls({ state: undefined, friendshipFailed: true }))
    expect(screen.getByText('Amitié indisponible')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Réessayer' })).toBeTruthy()
  })

  it("keeps the shared button's English labels outside a Sites locale provider", () => {
    render(controls())
    expect(screen.getByRole('button', { name: /Add friend/ })).toBeTruthy()
  })
})

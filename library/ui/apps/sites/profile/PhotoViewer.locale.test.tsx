// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react'
import type { ComponentProps } from 'react'
import { afterEach, describe, expect, it } from 'vitest'

import { SitesLocaleContext } from '../chrome/sites-locale'
import { PhotoViewer } from './PhotoViewer'
import { profileCopy } from './profile-copy'

afterEach(cleanup)

const NO_OP = () => {}

function Link({ to, ...props }: ComponentProps<'a'> & { to: string }) {
  return <a href={to} {...props} />
}

const DETAILS = {
  date: '3/3/2026',
  takenBy: { name: 'Sam', href: '/profile/0x1' },
  place: { label: 'Genesis Plaza', href: '/places/1', jumpInHref: '/play?position=0,0' },
  people: [{ name: 'Lee', isGuest: true, wearables: [{ id: 'w1', label: 'Red Hat' }] }]
}

function viewer(copy?: ComponentProps<typeof PhotoViewer>['copy']) {
  return (
    <PhotoViewer
      variant="page"
      imageUrl="https://example.org/photo.jpg"
      alt="Genesis Plaza"
      label="Photo"
      details={DETAILS}
      download={{ href: 'https://example.org/photo.jpg', fileName: 'photo.jpg' }}
      onPrevious={NO_OP}
      onNext={NO_OP}
      actions={{ shareHref: 'https://x.com/intent/post', onCopy: NO_OP }}
      linkComponent={Link}
      copy={copy}
    />
  )
}

describe('PhotoViewer language', () => {
  it('names its controls and details panel in the copy it is given', () => {
    render(viewer(profileCopy.es.photoViewer))
    expect(screen.getByRole('link', { name: 'Compartir en X' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Copiar enlace' })).toBeTruthy()
    expect(screen.getByRole('link', { name: 'Descargar foto' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Información' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Foto anterior' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Foto siguiente' })).toBeTruthy()
    expect(screen.getByRole('heading', { name: 'información' })).toBeTruthy()
    expect(screen.getByRole('heading', { name: 'lugar' })).toBeTruthy()
    expect(screen.getByRole('heading', { name: 'personas' })).toBeTruthy()
    expect(screen.getByText('invitado')).toBeTruthy()
    expect(screen.getByText('Wearables coleccionables')).toBeTruthy()
    expect(screen.getByRole('link', { name: 'Entrar a Genesis Plaza' })).toHaveTextContent('Entrar')
    expect(screen.getByRole('link', { name: 'Sam' }).parentElement).toHaveTextContent(
      'Foto tomada por Sam'
    )
  })

  it('puts the photographer where the language puts them', () => {
    render(viewer(profileCopy.ja.photoViewer))
    expect(screen.getByRole('link', { name: 'Sam' }).parentElement).toHaveTextContent('Samが撮影')
  })

  it('stays in English without copy, even inside a Sites locale provider', () => {
    // The Reels page shows this viewer without copy and is not translated.
    render(
      <SitesLocaleContext.Provider value={{ locale: 'fr', onSelect: NO_OP }}>
        {viewer()}
      </SitesLocaleContext.Provider>
    )
    expect(screen.getByRole('link', { name: 'Jump in to Genesis Plaza' })).toHaveTextContent(
      'Jump in'
    )
    expect(screen.getByRole('link', { name: 'Share to X' })).toBeTruthy()
    expect(screen.getByRole('link', { name: 'Sam' }).parentElement).toHaveTextContent(
      'Photo taken by Sam'
    )
  })
})

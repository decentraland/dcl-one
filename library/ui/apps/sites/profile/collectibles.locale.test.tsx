// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react'
import type { ComponentProps, ReactNode } from 'react'
import { afterEach, describe, expect, it } from 'vitest'

import { SitesLocaleContext, type SitesLocale } from '../chrome/sites-locale'
import {
  categoryGlyph,
  collectibleBadges,
  CreationCard,
  LoadMore,
  ViewItemAction
} from './collectibles'
import { NameActions } from './ProfileAssetCard'
import { profileCopy } from './profile-copy'

afterEach(cleanup)

describe('Profile collection retries', () => {
  it('handles feminine nouns in retry and failure messages', () => {
    expect(profileCopy.es.screens.readingAgain('creaciones')).toBe('Volviendo a cargar creaciones.')
    expect(profileCopy.fr.collectibles.moreFailed('photos')).toBe(
      "Impossible de charger d'autres photos."
    )
  })
})

const NO_OP = () => {}

function Link({ href, ...props }: ComponentProps<'a'>) {
  return <a href={href} {...props} />
}

function inLocale(locale: SitesLocale, children: ReactNode) {
  return render(
    <SitesLocaleContext.Provider value={{ locale, onSelect: NO_OP }}>
      {children}
    </SitesLocaleContext.Provider>
  )
}

const ITEM = {
  name: 'Red Hat',
  network: 'polygon' as const,
  payment: { kind: 'none' as const },
  traits: { category: 'hat', bodyShapes: ['urn:BaseMale', 'urn:BaseFemale'], isSmart: true }
}

describe('collectible badges', () => {
  it('name the slot, body shape and smart badges in English by default', () => {
    render(
      <>
        {categoryGlyph('facial_hair')}
        {collectibleBadges({ bodyShapes: ['BaseFemale'], isSmart: true })}
      </>
    )
    expect(screen.getByRole('img', { name: 'Facial Hair' })).toBeTruthy()
    expect(screen.getByRole('img', { name: 'For female' })).toBeTruthy()
    expect(screen.getByRole('img', { name: 'Smart wearable' })).toBeTruthy()
  })

  it('name them in the copy they are given', () => {
    const copy = profileCopy.es.collectibles
    render(
      <>
        {categoryGlyph('upper_body', copy)}
        {collectibleBadges({ bodyShapes: ['BaseMale'], isSmart: false }, copy)}
      </>
    )
    expect(screen.getByRole('img', { name: 'Parte superior' })).toBeTruthy()
    expect(screen.getByRole('img', { name: 'Para cuerpo masculino' })).toBeTruthy()
  })

  it('keep the derived English name of a slot the copy does not list', () => {
    render(<>{categoryGlyph('hat', { categories: {} })}</>)
    expect(screen.getByRole('img', { name: 'Hat' })).toBeTruthy()
  })

  it('omit an unknown category even when its name is inherited', () => {
    expect(categoryGlyph('__proto__')).toBeUndefined()
    expect(categoryGlyph('constructor')).toBeUndefined()
  })

  it('draw nothing for neither a body shape nor a smart wearable', () => {
    expect(collectibleBadges({ bodyShapes: [], isSmart: false }, profileCopy.ja.collectibles)).toBe(
      undefined
    )
  })
})

describe('CreationCard language', () => {
  it("writes the price note, its action and its badges in the site's language", () => {
    inLocale(
      'fr',
      <CreationCard item={ITEM} href="/shop/items/1" onNavigate={NO_OP} linkComponent={Link} />
    )
    expect(screen.getByText('Pas à vendre')).toBeTruthy()
    expect(screen.getByRole('link', { name: 'Voir dans la boutique : Red Hat' })).toBeTruthy()
    expect(screen.getByRole('img', { name: 'Chapeau' })).toBeTruthy()
    expect(screen.getByRole('img', { name: 'Unisexe' })).toBeTruthy()
  })

  it('offers Buy in the site language for an item on sale', () => {
    inLocale(
      'ko',
      <CreationCard
        item={{ ...ITEM, payment: { kind: 'mana', mana: '10' } }}
        href="/shop/items/1"
        onNavigate={NO_OP}
        linkComponent={Link}
      />
    )
    expect(screen.getByRole('link', { name: 'Red Hat 구매' })).toBeTruthy()
  })

  it('names View in the site language', () => {
    inLocale('ja', <ViewItemAction href="/shop/items/1" onNavigate={NO_OP} name="Red Hat" />)
    expect(screen.getByRole('link', { name: 'Red Hatを表示' })).toHaveTextContent('表示')
  })
})

describe('NameActions language', () => {
  it('localizes both actions and keeps their destinations', () => {
    inLocale('es', <NameActions name="Sam" view="/names/1" navigate={() => NO_OP} />)
    expect(screen.getByRole('link', { name: 'Ver Sam' })).toHaveAttribute('href', '/names/1')
    expect(screen.getByRole('link', { name: 'Transferir Sam' })).toHaveAttribute(
      'href',
      '/names/1/transfer'
    )
  })
})

describe('LoadMore language', () => {
  it("writes Load more and the failure in the site's language with the caller's noun", () => {
    inLocale('es', <LoadMore noun="fotos" fetching={false} failed={false} onRequest={NO_OP} />)
    expect(screen.getByRole('button', { name: 'Cargar más' })).toBeTruthy()
    cleanup()
    inLocale('es', <LoadMore noun="fotos" fetching={false} failed onRequest={NO_OP} />)
    expect(screen.getByRole('status')).toHaveTextContent('No se pudieron cargar más fotos.')
    expect(screen.getByRole('button', { name: 'Reintentar' })).toBeTruthy()
  })

  it('stays in English outside a Sites locale provider', () => {
    render(<LoadMore noun="photos" fetching={false} failed onRequest={NO_OP} />)
    expect(screen.getByRole('status')).toHaveTextContent('More photos could not be loaded.')
  })
})

// @vitest-environment jsdom
import '../test/setup'
import { render, screen, waitFor } from '@testing-library/react'
import { useEffect, useState } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SitesLocale } from '@dcl/one-ui'
import en from './en.json'
import es from './es.json'
import ko from './ko.json'
import { TranslationProvider, useIntl, useTranslation } from '.'

vi.mock('./fr.json', () => {
  throw new Error('chunk not found')
})
const captureError = vi.hoisted(() => vi.fn())
vi.mock('../monitoring', () => ({ captureError }))

const effects = vi.fn()

function Page() {
  const { t } = useTranslation()
  const intl = useIntl()
  const [typed, setTyped] = useState('')
  useEffect(() => effects(t), [t])
  return (
    <>
      <h1>{t('collections_page.title')}</h1>
      <p>{t('collections_page.item_count', { count: 1 })}</p>
      <output>{intl.formatNumber(12345.5)}</output>
      <input value={typed} onChange={event => setTyped(event.target.value)} />
    </>
  )
}

const page = (locale?: SitesLocale) => (
  <TranslationProvider locale={locale} fallback={<p>loading</p>}>
    <Page />
  </TranslationProvider>
)

const title = (text: string) => screen.findByRole('heading', { name: text })

beforeEach(() => {
  effects.mockClear()
  captureError.mockClear()
})

describe('TranslationProvider', () => {
  it('shows English from the first render', () => {
    render(page())
    expect(screen.getByRole('heading')).toHaveTextContent(en.collections_page.title)
    expect(screen.getByRole('status')).toHaveTextContent('12,345.5')
  })

  it('waits for another language instead of showing English first', async () => {
    render(page('es'))
    expect(screen.getByText('loading')).toBeInTheDocument()
    expect(screen.queryByRole('heading')).toBeNull()
    await title(es.collections_page.title)
    expect(screen.getByRole('status')).toHaveTextContent('12.345,5')
  })

  it('changes the language in place, keeping the page and what was typed', async () => {
    const { rerender } = render(page('en'))
    const input = screen.getByRole('textbox')
    rerender(page('ko'))
    expect(screen.queryByText('loading')).toBeNull()
    await title(ko.collections_page.title)
    expect(screen.getByRole('textbox')).toBe(input)
    await waitFor(() => expect(effects).toHaveBeenCalledTimes(2))
  })

  it('keeps the same functions while the language stays', () => {
    const { rerender } = render(page('en'))
    rerender(page('en'))
    expect(effects).toHaveBeenCalledTimes(1)
  })

  it('shows English and reports it when the file of the language fails to load', async () => {
    render(page('fr'))
    await title(en.collections_page.title)
    expect(captureError).toHaveBeenCalledWith(expect.anything(), { flow: 'load_translation', locale: 'fr' })
  })
})

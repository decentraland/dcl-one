// @vitest-environment jsdom
import '@/data/lib/creators/test/setup'
import { useState } from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { SitesLocale } from '@dcl/one-ui'
import { TranslationProvider } from '@/data/lib/creators/intl'
import { PriceField, type PriceFormValues } from './PriceField'

vi.mock('../../../hooks/useSales', () => ({ useManaUsdRate: () => ({ data: undefined }) }))

const onAmount = vi.fn()

function Form({ initial }: { initial: string }) {
  const [values, setValues] = useState<PriceFormValues>({ currency: 'mana', amount: initial })
  onAmount(values.amount)
  return <PriceField label="Price" values={values} onChange={setValues} testId="price" />
}

async function field(locale: SitesLocale, initial = '') {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <TranslationProvider locale={locale}>
        <Form initial={initial} />
      </TranslationProvider>
    </QueryClientProvider>
  )
  return screen.findByTestId('price-input')
}

describe('PriceField', () => {
  it.each<[SitesLocale, string, string, string]>([
    ['es', '1,255', '1,25', '1.25'],
    ['es', '12,500', '12,50', '12.50'],
    ['es', '12.500', '12500', '12500'],
    ['es', '1.234,56', '1234,56', '1234.56'],
    ['fr', '12,505', '12,50', '12.50'],
    ['en', '1,255.505', '1255.50', '1255.50']
  ])('reads a MANA price typed key by key in %s: %s', async (locale, typed, shown, amount) => {
    const input = await field(locale)
    await userEvent.type(input, typed)
    expect(input).toHaveValue(shown)
    expect(onAmount).toHaveBeenLastCalledWith(amount)
  })

  it('shows a saved price with the comma of the language, and drops a third decimal typed after it', async () => {
    const input = await field('es', '12.50')
    expect(input).toHaveValue('12,50')
    await userEvent.type(input, '0')
    expect(input).toHaveValue('12,50')
    expect(onAmount).toHaveBeenLastCalledWith('12.50')
  })
})
